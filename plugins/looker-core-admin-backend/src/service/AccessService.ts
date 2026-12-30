import type { LoggerService } from '@backstage/backend-plugin-api';
import { isGcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { isAuditAfterWriteError } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  approversFor,
  computeQueuePositions,
  decideRequest,
  isAllowedUserEmail,
  normalizeEmail,
  planPromotions,
  planReplacement,
  seatAvailability,
  type SeatState,
  type CreateRequestBody,
  type LookerCoreAdminConfig,
  type ManagedGroup,
  type ReplacementBody,
  type TierPolicy,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { seatState } from './demand';
import {
  ConflictError,
  type LookerStore,
  type StoredRequest,
} from '../database/LookerStore';
import type { MembershipWriter } from './membershipWriter';
import { causeOfRemoval, type RemovalCause } from './removalCause';

/** HTTP status of each refusal code (spec §5.2 error envelope); any other code is a 409. */
const STATUS: Record<string, number> = {
  UNKNOWN_GROUP: 404,
  NOT_FOUND: 404,
  REASON_REQUIRED: 400,
  SAME_USER: 400,
  NOT_AN_APPROVER: 403,
  NOT_ALLOWED: 403,
  USER_DOMAIN_NOT_ALLOWED: 403,
  UPSTREAM_UNAVAILABLE: 503,
};

/**
 * A refused access operation: `code` is the policy reason (e.g. `DUPLICATE_REQUEST`), `status` its HTTP status.
 * The message never carries a token or a directory payload.
 *
 * @public
 */
export class AccessError extends Error {
  readonly name = 'AccessError';
  readonly status: number;
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.status = STATUS[code] ?? 409;
  }
}

/**
 * What the directory says about an account. Three outcomes, never two: `inactive` comes only from a successful
 * lookup that names the account; a failed lookup or an account the directory does not know is `unknown`, which
 * never leads to a destructive action (here: the operation is refused as retryable, `UPSTREAM_UNAVAILABLE`).
 *
 * @public
 */
export type DirectoryActivity = 'active' | 'inactive' | 'unknown';

/** What Looker says, at a retry, of the seat an inactivity removal waits for. @public */
export type SeatUse = 'unused' | 'used' | 'unknown' | 'unnamed' | 'not_needed';

/** A removal of an account Looker does not name is given up at this retry: a day of the default sync. */
const UNNAMED_TRIES = 8;

/** @public */
export interface AccessServiceOptions {
  store: LookerStore;
  writer: MembershipWriter;
  config: LookerCoreAdminConfig;
  activityOf: (email: string) => Promise<DirectoryActivity>;
  logger: LoggerService;
  now?: () => Date;
  /**
   * Looks again, before a retry writes an inactivity removal, whether the seat is still unused: `used` drops the
   * removal, `unknown` leaves it for a later retry, `unnamed` (Looker no longer names the account) does so a bounded
   * number of times.
   */
  stillUnused: (removal: StoredRequest, deadline?: number) => Promise<SeatUse>;
  /**
   * Looked at before every write of a departure, the first as the retries: `stands` writes it, `unknown` leaves it
   * for a later retry, `not` closes it without writing.
   */
  departureStands?: (
    removal: StoredRequest,
  ) => Promise<'stands' | 'unknown' | 'not'>;
  /** Tells people of a change, inside its transaction. */
  notify?: (
    tx: LookerStore,
    verb: string,
    request: StoredRequest,
    reason?: string,
    actor?: string,
  ) => Promise<void>;
}

/** @public */
export interface ActorContext {
  /** Holds `looker.admin.manage` (decided by the router through the permission framework). */
  isAdmin: boolean;
}

/** What filing a request for oneself would give now. @public */
export interface RequestPreview {
  outcome: 'provision' | 'queue' | 'pending_approval' | 'refused';
  /** Policy code of a refusal. */
  reason?: string;
  queuePosition?: number;
}

/** A request the actor may decide, with its group and the seats taken against the caps. @public */
export interface PendingApproval {
  request: StoredRequest;
  group: ManagedGroup;
  seats: { used: number; cap?: number; tierUsed?: number; tierCap?: number };
}

/** Statuses of a request that is still open on its group (blocks a duplicate). */
const OPEN = ['pending_approval', 'queued', 'approved'] as const;

/** `tier` is absent once the tier of a group dropped from the configuration is gone too. */
type Locked = { tx: LookerStore; group: ManagedGroup; tier?: TierPolicy };

const DAY_MS = 86_400_000;

/** Outcome of the locked step before a write: already closed, or to be written (or already seated). */
type BeforeAdd = {
  done?: StoredRequest;
  undo?: StoredRequest;
  promoted?: StoredRequest[];
  write?: StoredRequest;
  /** This is the first time the add is tried. */
  first?: boolean;
  added?: StoredRequest;
};

/**
 * The access workflow of spec §3.3–§3.4 and §4.1: requests, approvals, the FIFO waitlist, self-revocation and
 * replacements.
 *
 * Concurrency: every transaction that reads or changes seats, the queue or a request status holds the group's and
 * then the tier's advisory locks (the tier cap spans groups), so seat counts are read and changed one decision at a
 * time. Audit rows are written in the same transaction as the change they record.
 *
 * Cloud Identity writes go through the membership writer (shadow mode, audit) outside the transactions, between a
 * locked re-validation and a locked completion. A write that is skipped (shadow mode), fails, or cannot be checked
 * (directory unavailable) leaves the request `approved`: an approved grant keeps its seat reserved, and
 * `retryApproved()` re-validates and finishes it. A replacement completes in two steps: the incoming user is seated,
 * then the outgoing user's removal is an approved `revoke` request of its own, retried until it is written; if the
 * outgoing user's seat was freed during the incoming `add`, the replacement is rejected and the `add` undone instead.
 * The same holds for any request closed after an `add` of its own was tried (`takeBack`, #40).
 * A removal Cloud Identity refuses for good (`INVALID_REQUEST`) is never retried: that `revoke` (the outgoing user's
 * removal or the undo of an `add`) ends `failed` and releases its seat like any refused revoke; the replacement keeps
 * its own outcome, and no `looker.replacement.remove_failed` or `undo_failed` row is written (nothing is retried).
 *
 * @public
 */
export class AccessService {
  private readonly now: () => Date;

  constructor(private readonly o: AccessServiceOptions) {
    this.now = o.now ?? (() => new Date());
  }

  // --- Requests ---

  async createRequest(
    actorEmail: string,
    body: CreateRequestBody,
    ctx: ActorContext = { isAdmin: false },
  ): Promise<StoredRequest> {
    const actor = normalizeEmail(actorEmail);
    const target = normalizeEmail(body.targetEmail ?? actor);
    if (body.requestType === 'revoke') {
      return this.createRevoke(actor, target, body, ctx);
    }
    // Same order for everybody: the address rule, then the group, then, for who may act for this account, the
    // account. Every other request is validated when it is decided.
    this.assertAllowedDomain(target);
    const asked = await this.validateGroup(body.groupId);
    const actsForTarget =
      target === actor || ctx.isAdmin || isManagerOf(asked, actor);
    if (actsForTarget) await this.assertAccountMayHoldSeat(target);
    const { created, promoted } = await this.o.store.transaction(async tx => {
      const { group, tier } = await this.lockedGroup(tx, body.groupId);
      // Seats freed since the last decision go to the head of the queue before any new request.
      const promotedFirst = tier
        ? await this.promoteInTx(tx, tier, `system:queue`)
        : [];
      const state = tier ? await seatState(tx, tier) : undefined;
      const seats = group ? await tx.listSeats({ groupId: group.id }) : [];
      const open = group
        ? await tx.listRequests({ statuses: OPEN, groupIds: [group.id] })
        : [];
      const decision = decideRequest({
        targetEmail: target,
        requesterEmail: actor,
        group,
        tier,
        preApprovedDomains: this.o.config.governance.preApprovedDomains,
        defaultApprovers: this.o.config.governance.defaultApprovers,
        // Without that right, a duplicate is one of the caller's own open requests.
        groupMembers: actsForTarget ? seats.map(s => s.userEmail) : [],
        openRequestTargets: open
          .filter(
            r =>
              r.requestType !== 'revoke' &&
              (actsForTarget || r.requesterEmail === actor),
          )
          .map(r => r.targetEmail),
        seatAvailable:
          !!group && !!state && seatAvailability(state, group.id).available,
        requesterMayActForOthers: actsForTarget,
      });
      if (decision.outcome === 'refuse') throw new AccessError(decision.reason);
      // Every other request meets the same check when it is approved.
      if (group && actsForTarget) {
        await this.refuseWhileRemovalPending(tx, group.id, target);
      }
      const at = this.iso();
      let status: StoredRequest['status'] = 'pending_approval';
      if (decision.outcome === 'provision') status = 'approved';
      else if (decision.outcome === 'queue') status = 'queued';
      const request = await tx.insertRequest({
        requestType: 'grant',
        requesterEmail: actor,
        targetEmail: target,
        groupId: group!.id,
        justification: body.justification,
        ticketRef: body.ticketRef,
        status,
        createdAt: at,
        ...(status === 'approved' ? { decidedAt: at } : {}),
        ...(status === 'queued' ? { queuedAt: at } : {}),
      });
      if (status === 'queued') await this.renumberQueue(tx, tier!);
      await this.auditRequest(tx, 'create', actor, request);
      return { created: request, promoted: promotedFirst };
    });
    await this.completeAll(promoted, 'system:queue');
    if (created.status === 'approved') await this.complete(created, actor);
    return this.reload(created.id);
  }

  /**
   * The answer of the rules for one's own request on a group, before it is sent: nothing is written. A refusal is
   * an answer; an unavailable directory stays an error.
   */
  async preview(actorEmail: string, groupId: string): Promise<RequestPreview> {
    const actor = normalizeEmail(actorEmail);
    try {
      this.assertAllowedDomain(actor);
      await this.validateGroup(groupId);
      await this.assertAccountMayHoldSeat(actor);
      return await this.o.store.transaction(async tx => {
        const locked = await this.lockedGroup(tx, groupId);
        const group = locked.group!;
        const tier = locked.tier!;
        // A seat freed since the last decision goes to the head of the queue first, as a request would do.
        const state = await seatState(tx, tier);
        const served = new Set(planPromotions(state));
        const queue = state.queue.filter(q => !served.has(q.requestId));
        const after = {
          ...state,
          queue,
          activeSeats: [
            ...state.activeSeats,
            ...state.queue.filter(q => served.has(q.requestId)),
          ],
        };
        const seats = await tx.listSeats({ groupId });
        const open = await tx.listRequests({
          statuses: OPEN,
          groupIds: [groupId],
        });
        const decision = decideRequest({
          targetEmail: actor,
          requesterEmail: actor,
          group,
          tier,
          preApprovedDomains: this.o.config.governance.preApprovedDomains,
          defaultApprovers: this.o.config.governance.defaultApprovers,
          groupMembers: seats.map(s => s.userEmail),
          openRequestTargets: open
            .filter(r => r.requestType !== 'revoke')
            .map(r => r.targetEmail),
          seatAvailable: seatAvailability(after, groupId).available,
          requesterMayActForOthers: false,
        });
        if (decision.outcome === 'refuse') {
          throw new AccessError(decision.reason);
        }
        await this.refuseWhileRemovalPending(tx, groupId, actor);
        if (decision.outcome !== 'queue') return { outcome: decision.outcome };
        return {
          outcome: decision.outcome,
          queuePosition: queue.filter(q => q.groupId === groupId).length + 1,
        };
      });
    } catch (e) {
      if (e instanceof AccessError && e.status < 500) {
        return { outcome: 'refused', reason: e.code };
      }
      throw e;
    }
  }

  /**
   * Gives up a request that is still waiting (for an approver or for a seat): by who filed it or for whom it was
   * filed. An approved request is not withdrawn: its write may be in flight.
   */
  async withdraw(id: string, actorEmail: string): Promise<StoredRequest> {
    const actor = normalizeEmail(actorEmail);
    return this.o.store.transaction(async tx => {
      const first = await tx.getRequest(id);
      if (
        !first ||
        (first.requesterEmail !== actor && first.targetEmail !== actor)
      ) {
        throw new AccessError('NOT_FOUND', 'Unknown request');
      }
      const { tier } = await this.lockedGroup(tx, first.groupId);
      const r = (await tx.getRequest(id))!;
      if (r.status !== 'pending_approval' && r.status !== 'queued') {
        throw new AccessError('NOT_PENDING', `The request is ${r.status}`);
      }
      const done = await tx.transitionRequest(id, [r.status], {
        status: 'withdrawn',
        // Nobody decided it: an approval that had put it in the waiting list is not its end, nor is its comment.
        approverEmail: null,
        decisionReason: null,
        decidedAt: this.iso(),
        queuePosition: null,
      });
      await this.auditRequest(tx, 'withdraw', actor, done);
      if (r.status === 'queued' && tier) await this.renumberQueue(tx, tier);
      return done;
    });
  }

  /**
   * The requests waiting for a decision that `actor` may take: never their own, and only those they are an approver
   * of, or all for an administrator. A read: no lock, the decision itself checks again.
   */
  async approvals(
    actorEmail: string,
    ctx: ActorContext,
  ): Promise<PendingApproval[]> {
    const actor = normalizeEmail(actorEmail);
    const out: PendingApproval[] = [];
    const states = new Map<string, SeatState>();
    for (const request of await this.o.store.listRequests({
      statuses: ['pending_approval'],
    })) {
      const group = await this.o.store.getGroup(request.groupId);
      const tier = group && this.o.config.tiers[group.roleTier];
      if (!group?.active || !tier) continue;
      if (actor === request.requesterEmail || actor === request.targetEmail) {
        continue;
      }
      const approvers = approversFor({
        group,
        tier,
        defaultApprovers: this.o.config.governance.defaultApprovers,
        requesterEmail: request.requesterEmail,
        targetEmail: request.targetEmail,
      });
      if (!ctx.isAdmin && !approvers.includes(actor)) continue;
      let state = states.get(tier.id);
      if (!state) {
        state = await seatState(this.o.store, tier);
        states.set(tier.id, state);
      }
      // A cap of 0 is no cap. The seats of the other groups concern who decides on every group, or a shared cap.
      const cap = group.seatCap || undefined;
      const tierCap = tier.globalSeatCap || undefined;
      const wholeTier =
        ctx.isAdmin ||
        this.o.config.governance.defaultApprovers.includes(actor) ||
        tierCap !== undefined;
      out.push({
        request,
        group,
        seats: {
          used: state.activeSeats.filter(s => s.groupId === group.id).length,
          ...(cap ? { cap } : {}),
          ...(wholeTier ? { tierUsed: state.activeSeats.length } : {}),
          ...(tierCap ? { tierCap } : {}),
        },
      });
    }
    return out;
  }

  async approve(
    id: string,
    actorEmail: string,
    body: { comment?: string },
    ctx: ActorContext,
  ): Promise<StoredRequest> {
    const actor = normalizeEmail(actorEmail);
    // Authorisation comes first: nobody is looked up for an actor who may not decide. The directory call stays
    // outside the locks, and eligibility is checked again under them.
    const filed = await this.o.store.transaction(
      async tx => (await this.decidable(tx, id, actor, ctx)).request,
    );
    const activity = await this.accountActivity(filed.targetEmail);
    const { decided, promoted } = await this.o.store.transaction(async tx => {
      const { request, group, tier } = await this.decidable(tx, id, actor, ctx);
      // Refused here, the request stays pending: the approver rejects it with their own reason, or tries again.
      if (activity === 'inactive') throw inactiveAccount();
      // A request of one's own was validated when filed: an approval recorded during an outage is retried.
      if (
        activity === 'unknown' &&
        request.requesterEmail !== request.targetEmail
      ) {
        throw directoryUnavailable();
      }
      // One account, one seat per group: never a second reservation.
      if (await tx.getSeat(group.id, request.targetEmail)) {
        throw new AccessError('ALREADY_MEMBER');
      }
      const reserved = await tx.listRequests({
        statuses: ['approved', 'queued'],
        groupIds: [group.id],
        targetEmail: request.targetEmail,
      });
      if (reserved.some(r => r.requestType !== 'revoke')) {
        throw new AccessError('DUPLICATE_REQUEST');
      }
      await this.refuseWhileRemovalPending(tx, group.id, request.targetEmail);
      const promotedFirst = await this.promoteInTx(tx, tier, 'system:queue');
      const state = await seatState(tx, tier);
      const free = seatAvailability(state, group.id).available;
      const at = this.iso();
      const r = await tx.transitionRequest(id, ['pending_approval'], {
        status: free ? 'approved' : 'queued',
        approverEmail: actor,
        decisionReason: body.comment,
        decidedAt: at,
        ...(free ? {} : { queuedAt: at }),
      });
      if (!free) await this.renumberQueue(tx, tier);
      await this.auditRequest(tx, 'approve', actor, r, body.comment);
      return { decided: r, promoted: promotedFirst };
    });
    await this.completeAll(promoted, 'system:queue');
    if (decided.status === 'approved') await this.complete(decided, actor);
    return this.reload(id);
  }

  async reject(
    id: string,
    actorEmail: string,
    reason: string,
    ctx: ActorContext,
  ): Promise<StoredRequest> {
    const actor = normalizeEmail(actorEmail);
    const why = reason.trim();
    if (!why)
      throw new AccessError('REASON_REQUIRED', 'A rejection needs a reason');
    return this.o.store.transaction(async tx => {
      await this.decidable(tx, id, actor, ctx);
      const r = await tx.transitionRequest(id, ['pending_approval'], {
        status: 'rejected',
        approverEmail: actor,
        decisionReason: why,
        decidedAt: this.iso(),
      });
      await this.auditRequest(tx, 'reject', actor, r, why);
      return r;
    });
  }

  /**
   * Closes an approved request on an administrator's order (#39), with their reason: the seat it reserved is freed
   * and the head of the queue promoted in the same transaction.
   */
  async cancel(
    id: string,
    actorEmail: string,
    reason: string,
    ctx: ActorContext,
  ): Promise<StoredRequest> {
    const actor = normalizeEmail(actorEmail);
    if (!ctx.isAdmin) {
      throw new AccessError(
        'NOT_ALLOWED',
        'Only an admin may cancel a request',
      );
    }
    const why = reason.trim();
    if (!why)
      throw new AccessError('REASON_REQUIRED', 'A cancellation needs a reason');
    const { done, promoted, undo } = await this.o.store.transaction(
      async tx => {
        const first = await tx.getRequest(id);
        if (!first) throw new AccessError('NOT_FOUND', 'Unknown request');
        const { tier } = await this.lockedGroup(tx, first.groupId);
        const r = (await tx.getRequest(id))!;
        if (r.status !== 'approved') {
          throw new AccessError('NOT_APPROVED', `The request is ${r.status}`);
        }
        // A removal may already have been written: closing it would keep a seat nobody is a member for.
        if (r.requestType === 'revoke') {
          throw new AccessError(
            'NOT_CANCELLABLE',
            'A removal cannot be cancelled: it is retried until written',
          );
        }
        const cancelled = await tx.transitionRequest(id, ['approved'], {
          status: 'rejected',
          approverEmail: actor,
          decisionReason: why,
          decidedAt: this.iso(),
        });
        await this.auditRequest(tx, 'cancel', actor, cancelled, why);
        return {
          done: cancelled,
          undo: await this.takeBack(tx, cancelled, actor),
          promoted: await this.promoteInTx(tx, tier, actor),
        };
      },
    );
    await this.completeUndo(done, undo, actor);
    await this.completeAll(promoted, 'system:queue');
    return done;
  }

  // --- Replacement (spec §4.1 replace-user) ---

  async replace(
    actorEmail: string,
    body: ReplacementBody,
    ctx: ActorContext,
  ): Promise<StoredRequest> {
    const actor = normalizeEmail(actorEmail);
    const incoming = normalizeEmail(body.incomingUserEmail);
    const outgoing = normalizeEmail(body.outgoingUserEmail);
    if (
      !isAllowedUserEmail(
        incoming,
        this.o.config.governance.allowedUserEmailDomains,
      )
    ) {
      throw new AccessError(
        'USER_DOMAIN_NOT_ALLOWED',
        'This account is outside the allowed e-mail domains',
      );
    }
    // Authorisation comes first (the plan below repeats it under the locks); the directory call is outside them.
    const asked = await this.validateGroup(body.groupId);
    if (!ctx.isAdmin && !isManagerOf(asked, actor)) {
      throw new AccessError('NOT_ALLOWED');
    }
    const activity = await this.accountActivity(incoming);
    const created = await this.o.store.transaction(async tx => {
      const { group } = await this.lockedGroup(tx, body.groupId);
      if (!group) throw new AccessError('UNKNOWN_GROUP');
      const seats = await tx.listSeats({ groupId: group.id });
      const plan = planReplacement({
        requesterEmail: actor,
        requesterIsAdmin: ctx.isAdmin,
        group,
        groupMembers: seats.map(s => s.userEmail),
        outgoingEmail: outgoing,
        incomingEmail: incoming,
        incomingActive: activity !== 'inactive',
      });
      if (!plan.ok) throw new AccessError(plan.reason);
      // The requester was authorised by the plan above.
      if (activity === 'unknown') throw directoryUnavailable();
      // Idempotence: one open operation per user and group.
      // A grant still waiting for a decision for somebody who already has a seat holds nothing: not an operation.
      const seated = new Set(seats.map(s => s.userEmail));
      const open = (
        await tx.listRequests({ statuses: OPEN, groupIds: [group.id] })
      ).filter(
        r =>
          r.status !== 'pending_approval' ||
          r.requestType !== 'grant' ||
          !seated.has(r.targetEmail),
      );
      if (
        open.some(
          r =>
            [r.targetEmail, r.replacedEmail].includes(incoming) ||
            [r.targetEmail, r.replacedEmail].includes(outgoing),
        )
      ) {
        throw new AccessError('DUPLICATE_REQUEST');
      }
      const at = this.iso();
      const r = await tx.insertRequest({
        requestType: 'replace',
        requesterEmail: actor,
        targetEmail: incoming,
        replacedEmail: outgoing,
        groupId: group.id,
        justification: body.reason,
        ticketRef: body.ticketRef,
        status: 'approved',
        createdAt: at,
        decidedAt: at,
      });
      await this.auditRequest(tx, 'create', actor, r, body.reason);
      return r;
    });
    await this.complete(created, actor);
    return this.reload(created.id);
  }

  // --- Jobs ---

  /**
   * Re-validates and finishes every `approved` request whose Cloud Identity write did not happen (shadow mode turned
   * off, an upstream failure, the directory unavailable). One failing request does not stop the others. Returns the
   * ids that left `approved`.
   */
  async retryApproved(
    actor = 'system:retry',
    deadline?: number,
  ): Promise<string[]> {
    const done: string[] = [];
    for (const r of await this.o.store.listRequests({
      statuses: ['approved'],
    })) {
      try {
        const after = await this.complete(r, actor, { deadline });
        if (after.status !== 'approved') done.push(r.id);
      } catch (e) {
        this.o.logger.warn(
          `Retry of request ${r.id} failed (${errorName(
            e,
          )}); it stays approved`,
        );
      }
    }
    return done;
  }

  /** Promotes the queued requests of a tier that now have a seat (FIFO, spec §3.4), then provisions them. */
  async promoteQueued(
    tierId: string,
    actor = 'system:queue',
  ): Promise<string[]> {
    const tier = this.o.config.tiers[tierId];
    if (!tier) return [];
    const promoted = await this.o.store.transaction(async tx => {
      await tx.lockTier(tier.id);
      return this.promoteInTx(tx, tier, actor);
    });
    await this.completeAll(promoted, actor);
    return promoted.map(r => r.id);
  }

  // --- Internals: decisions ---

  private async createRevoke(
    actor: string,
    target: string,
    body: CreateRequestBody,
    ctx: ActorContext,
  ): Promise<StoredRequest> {
    const created = await this.o.store.transaction(async tx => {
      const { group } = await this.lockedGroup(tx, body.groupId);
      if (!group) throw new AccessError('UNKNOWN_GROUP');
      if (target !== actor && !ctx.isAdmin && !isManagerOf(group, actor)) {
        throw new AccessError(
          'NOT_ALLOWED',
          'Only the user, the group manager or an admin may revoke a seat',
        );
      }
      if (!(await tx.getSeat(group.id, target)))
        throw new AccessError('NOT_A_MEMBER');
      const pending = await tx.listRequests({
        statuses: ['approved'],
        groupIds: [group.id],
        targetEmail: target,
      });
      // A removal that waits for inactivity gives way to another reason: it is written for that one.
      const waiting = pending.find(r => r.requestType === 'revoke');
      if (waiting) {
        const cause = causeOfRemoval(actor, target);
        if (
          cause === 'inactivity' ||
          (await tx.removalCause(waiting.id)) !== 'inactivity'
        ) {
          throw new AccessError('DUPLICATE_REQUEST');
        }
        await tx.setRemovalCause(waiting.id, cause);
        // What the one who takes it over wrote is kept with the fact.
        await this.auditRequest(
          tx,
          'take_over',
          actor,
          {
            ...waiting,
            justification: body.justification,
            ticketRef: body.ticketRef,
          },
          undefined,
          { cause },
        );
        return waiting;
      }
      const r = await this.insertRevoke(tx, {
        actor,
        target,
        groupId: group.id,
        justification: body.justification,
        ticketRef: body.ticketRef,
      });
      return r;
    });
    await this.complete(created, actor);
    return this.reload(created.id);
  }

  private async insertRevoke(
    tx: LookerStore,
    r: {
      actor: string;
      target: string;
      groupId: string;
      justification?: string;
      ticketRef?: string;
      undoes?: string;
      /** Given by a replacement; otherwise told from who files it. */
      cause?: RemovalCause;
    },
  ): Promise<StoredRequest> {
    const at = this.iso();
    const created = await tx.insertRequest({
      requestType: 'revoke',
      requesterEmail: r.actor,
      targetEmail: r.target,
      groupId: r.groupId,
      justification: r.justification,
      ticketRef: r.ticketRef,
      undoes: r.undoes,
      status: 'approved',
      createdAt: at,
      decidedAt: at,
    });
    if (!r.undoes) {
      await tx.setRemovalCause(
        created.id,
        r.cause ?? causeOfRemoval(r.actor, r.target),
      );
    }
    await this.auditRequest(tx, 'create', r.actor, created);
    return created;
  }

  /** Loads a request for a decision, under its locks: it must exist, be pending, and the actor must be eligible. */
  private async decidable(
    tx: LookerStore,
    id: string,
    actor: string,
    ctx: ActorContext,
  ): Promise<{
    request: StoredRequest;
    group: ManagedGroup;
    tier: TierPolicy;
  }> {
    const first = await tx.getRequest(id);
    if (!first) throw new AccessError('NOT_FOUND', 'Unknown request');
    const { group, tier } = await this.lockedGroup(tx, first.groupId);
    if (!group || !tier) throw new AccessError('UNKNOWN_GROUP');
    const request = (await tx.getRequest(id))!;
    // No self-approval, whatever the actor's role.
    const self =
      actor === request.requesterEmail || actor === request.targetEmail;
    const eligible =
      ctx.isAdmin ||
      approversFor({
        group,
        tier,
        defaultApprovers: this.o.config.governance.defaultApprovers,
        requesterEmail: request.requesterEmail,
        targetEmail: request.targetEmail,
      }).includes(actor);
    if (self || !eligible) {
      throw new AccessError(
        'NOT_AN_APPROVER',
        'You may not decide this request',
      );
    }
    if (request.status !== 'pending_approval') {
      throw new AccessError('NOT_PENDING', `The request is ${request.status}`);
    }
    // A group removed from configuration takes no new seat.
    if (!group.active) throw new AccessError('GROUP_INACTIVE');
    return { request, group, tier };
  }

  // --- Internals: completion (Cloud Identity writes) ---

  private async completeAll(requests: StoredRequest[], actor: string) {
    for (const r of requests) {
      try {
        await this.complete(r, actor);
      } catch (e) {
        this.o.logger.warn(
          `Request ${r.id} could not be completed now (${errorName(
            e,
          )}); it stays approved for a retry`,
        );
      }
    }
  }

  /** Finishes an approved request: re-validates it under the locks, writes to Cloud Identity, records the result. */
  private complete(
    r: StoredRequest,
    actor: string,
    retry?: { deadline?: number },
  ): Promise<StoredRequest> {
    if (r.requestType === 'revoke') {
      return retry
        ? this.retryRevoke(r, actor, retry.deadline)
        : this.completeRevoke(r, actor);
    }
    if (r.requestType === 'replace') return this.completeReplacement(r, actor);
    return this.completeGrant(r, actor);
  }

  private async completeGrant(
    request: StoredRequest,
    actor: string,
  ): Promise<StoredRequest> {
    const lookup = await this.lookUp(request.targetEmail);
    const activity = lookup === 'unreachable' ? 'unknown' : lookup;
    const check = await this.locked<BeforeAdd>(
      request.groupId,
      async ({ tx, group, tier }) => {
        const r = await tx.getRequest(request.id);
        if (r?.status !== 'approved') return { done: r ?? request };
        // A group removed from configuration takes no new seat, whatever the directory says.
        if (!group.active) {
          return this.rejectBySystem(tx, r, 'GROUP_INACTIVE', actor);
        }
        if (activity === 'unknown') {
          // Retried later, never decided on a guess. Past the age limit, a directory that answers and still does not
          // confirm the account ends it (#39); a directory that cannot be reached never does.
          if (lookup !== 'unknown' || !this.tooOld(r)) return { done: r };
          return {
            ...(await this.rejectBySystem(tx, r, 'TARGET_UNCONFIRMED', actor)),
            promoted: await this.promoteInTx(tx, tier, actor),
          };
        }
        if (activity === 'inactive') {
          return {
            ...(await this.rejectBySystem(tx, r, 'TARGET_INACTIVE', actor)),
            promoted: await this.promoteInTx(tx, tier, actor),
          };
        }
        if (await tx.getSeat(r.groupId, r.targetEmail)) {
          // Already seated (written by an earlier attempt or seen by a sync): finish without a second write.
          return { done: await this.markProvisioned(tx, r, actor) };
        }
        const confirmed = await tx.transitionRequest(r.id, ['approved'], {
          confirmedAt: this.iso(),
        });
        return {
          write: await this.markAddAttempt(tx, confirmed),
          first: !r.addAttemptedAt,
        };
      },
    );
    if (!check.write) {
      await this.completeUndo(check.done!, check.undo, actor);
      await this.completeAll(check.promoted ?? [], actor);
      return check.done!;
    }
    await this.lookBeforeAdd(request, check.first);
    const added = await this.write('add', request, request.targetEmail, actor);
    if (added === 'refused') return this.failBySystem(request, actor);
    if (added === 'skipped' && check.first) {
      await this.forgetAddAttempt(request.id);
    }
    if (added === 'retry') return this.takeBackIfClosed(request, actor);
    if (added !== 'executed') return request;
    const { done, undo } = await this.locked(
      request.groupId,
      async ({ tx }) => {
        const r = await tx.getRequest(request.id);
        // Closed while the add was in flight: what has just landed is taken back.
        if (r?.status !== 'approved') {
          return {
            done: r ?? request,
            undo: r && (await this.takeBack(tx, r, actor)),
          };
        }
        await this.seat(tx, r, r.targetEmail);
        return { done: await this.markProvisioned(tx, r, actor) };
      },
    );
    await this.completeUndo(done, undo, actor);
    return done;
  }

  /**
   * A removal for inactivity written late: who used their access meanwhile keeps it. Only such a removal is looked at
   * again: once a departure, somebody's request or a replacement has taken it over, it is written.
   */
  private async retryRevoke(
    request: StoredRequest,
    actor: string,
    deadline?: number,
  ): Promise<StoredRequest> {
    const { store } = this.o;
    const forInactivity = async (id: string) =>
      (await store.removalCause(id)) === 'inactivity';
    if (!(await forInactivity(request.id))) {
      return this.completeRevoke(request, actor);
    }
    const seen = await this.o.stillUnused(request, deadline);
    if (seen === 'unused') return this.completeRevoke(request, actor);
    if (seen === 'unknown') return request;
    if (seen === 'unnamed' && !(await this.triedEnough(request))) {
      return request;
    }
    // Taken over while Looker was read: the next retry writes it.
    if (!(await forInactivity(request.id))) return request;
    // The removal not taken may have landed (`looker.cancel.scope`): the plugin says what Google says.
    const member = await this.o.writer.isMember({
      groupId: request.groupId,
      email: request.targetEmail,
    });
    if (member === undefined) {
      await this.toCheck(request, 'held');
      return request;
    }
    if (!member) {
      // Nobody to name the account to: it is out of the group, so the removal is done.
      if (seen === 'unnamed') return this.completeRevoke(request, actor);
      const how = await this.foundOut(request);
      if (how === 'unknown') {
        await this.toCheck(request, 'held');
        return request;
      }
      if (how !== 'put_back') {
        // Gone from the directory, or taken out by somebody else: the removal is recorded, for that reason.
        await store.setRemovalCause(
          request.id,
          how === 'left' ? 'departure' : 'removal',
        );
        if (how === 'not_ours') {
          await this.toCheck(request, 'removed_by_other');
        }
        return this.recordRemoved(request, actor);
      }
      // As a grant does: recorded before the add is sent, so that it can be taken back.
      const marked = await this.locked(request.groupId, async ({ tx }) => {
        const r = await tx.getRequest(request.id);
        if (r?.status !== 'approved') return false;
        await tx.recordMembershipBefore(r.id, false);
        await this.markAddAttempt(tx, r);
        return true;
      });
      if (!marked) return request;
      const added = await this.write(
        'add',
        request,
        request.targetEmail,
        actor,
      );
      if (added === 'refused') return this.completeRevoke(request, actor);
      // Somebody may have taken the removal over while the account was being added back.
      if (added !== 'skipped' && !(await forInactivity(request.id))) {
        return this.takeAddBack(request, actor);
      }
      if (added !== 'executed') return request;
    }
    const { done, closed } = await this.locked(
      request.groupId,
      async ({ tx }) => {
        const r = await tx.getRequest(request.id);
        if (
          r?.status !== 'approved' ||
          (await tx.removalCause(r.id)) !== 'inactivity'
        ) {
          return { done: r ?? request, closed: false };
        }
        const seat = await tx.getSeat(r.groupId, r.targetEmail);
        // Nobody waits any more: the warning stands until the job takes it back and says so.
        if (seat && seen === 'used') {
          await tx.updateMembership(seat.id, {
            warn1SentAt: null,
            warn2SentAt: null,
            warning: null,
            status: 'active',
          });
        } else if (seat?.warning && seen === 'unnamed') {
          // Held back, not warned again: the job reports it at each run.
          await tx.updateMembership(seat.id, {
            warning: { ...seat.warning, blocked: true },
          });
        }
        const reason = {
          used: 'USED_SINCE',
          unnamed: 'ACCOUNT_NOT_NAMED',
          not_needed: 'NOT_NEEDED',
        }[seen];
        return {
          ...(await this.rejectBySystem(tx, r, reason, actor)),
          closed: true,
        };
      },
    );
    if (closed && seen === 'unnamed') await this.sayNotConfirmed(request);
    // Taken over between the add and the closing.
    if (!closed && !member) return this.takeAddBack(request, actor);
    return done;
  }

  /**
   * The account was added back while somebody removed it: the removal is written again. Still waiting, it is that
   * removal; already recorded as done, it is an `add` to undo, retried until written.
   */
  private async takeAddBack(
    request: StoredRequest,
    actor: string,
  ): Promise<StoredRequest> {
    const now = await this.reload(request.id);
    if (now.status === 'approved') return this.completeRevoke(now, actor);
    // Closed by another retry, which kept the seat: the add it made stands.
    if (now.status === 'rejected') return now;
    const removed = await this.write(
      'remove',
      request,
      request.targetEmail,
      actor,
    );
    if (removed === 'executed') return now;
    const undo = await this.locked(request.groupId, async ({ tx }) => ({
      request: await this.takeBack(tx, now, actor),
    }));
    await this.completeUndo(now, undo.request, actor);
    return now;
  }

  /** One more retry that found the account unnamed; true at the last one. */
  private async triedEnough(removal: StoredRequest) {
    const action = 'looker.inactivity.unnamed';
    const before = await this.o.store.countAudit(
      action,
      removal.targetEmail,
      removal.createdAt,
      removal.groupId,
    );
    await this.o.store.appendAudit({
      actor: 'system:retry',
      action,
      target: removal.targetEmail,
      dryRun: false,
      details: { groupId: removal.groupId, requestId: removal.id },
    });
    return before + 1 >= UNNAMED_TRIES;
  }

  /** Tells the administrators (`GET /v1/admin/jobs`) of a removal given up, without the address. */
  private async sayNotConfirmed(removal: StoredRequest) {
    this.o.logger.warn(
      `Removal ${removal.id} given up: Looker does not name the account; check it and remove the seat if needed`,
    );
    const run = await this.o.store.startJobRun('looker-activity', 'schedule');
    await this.o.store.finishJobRun(run, 'failed', {
      error: 'removal_not_confirmed',
      requestId: removal.id,
    });
  }

  private async completeRevoke(
    request: StoredRequest,
    actor: string,
  ): Promise<StoredRequest> {
    const departure =
      !request.undoes &&
      (await this.o.store.removalCause(request.id)) === 'departure'
        ? await this.o.departureStands?.(request)
        : undefined;
    if (departure === 'unknown') return request;
    const check = await this.locked<BeforeAdd & { close?: string }>(
      request.groupId,
      async ({ tx }) => {
        const r = await tx.getRequest(request.id);
        if (r?.status !== 'approved') return { done: r ?? request };
        if (departure === 'not') return { close: 'DEPARTURE_NOT_CONFIRMED' };
        // A removal that takes an add back never removes somebody who holds a seat by now (#41).
        if (r.undoes && (await tx.getSeat(r.groupId, r.targetEmail))) {
          return { close: 'SUPERSEDED' };
        }
        // A take-back filed before the look was recorded (#85).
        if (r.undoes && (await tx.getRequest(r.undoes))?.wasMember !== false) {
          return { close: 'MEMBER_KEPT' };
        }
        return { write: r };
      },
    );
    if (check.close) return this.closeUnwritten(request, check.close, actor);
    if (!check.write) return check.done!;
    const removed = await this.write(
      'remove',
      request,
      request.targetEmail,
      actor,
    );
    if (removed === 'refused') return this.failBySystem(request, actor);
    if (removed !== 'executed') return request;
    return this.recordRemoved(request, actor);
  }

  /** Records that the removal is done: the request `revoked`, the seat freed and the queue served. */
  private async recordRemoved(
    request: StoredRequest,
    actor: string,
  ): Promise<StoredRequest> {
    const { done, promoted } = await this.locked(
      request.groupId,
      async ({ tx, tier }) => {
        const r = await tx.getRequest(request.id);
        if (r?.status !== 'approved')
          return { done: r ?? request, promoted: [] };
        const seat = await tx.getSeat(r.groupId, r.targetEmail);
        if (seat) await tx.updateMembership(seat.id, { status: 'reclaimed' });
        const revoked = await tx.transitionRequest(r.id, ['approved'], {
          status: 'revoked',
        });
        await this.auditRequest(tx, 'revoke', actor, revoked);
        // The freed seat goes to the head of the queue in the same transaction (spec §3.4).
        return {
          done: revoked,
          promoted: await this.promoteInTx(tx, tier, actor),
        };
      },
    );
    await this.completeAll(promoted, 'system:queue');
    return done;
  }

  /**
   * Closes a removal that is not to be written any more. A write of it that answered an error may have gone through:
   * the membership is read at Google first and the account put back if it is gone. Where that cannot be told or done
   * (shadow mode, a group that cannot be read), the removal stays open and the administrators are told.
   */
  private async closeUnwritten(
    request: StoredRequest,
    reason: string,
    actor: string,
  ): Promise<StoredRequest> {
    const { store } = this.o;
    let added = false;
    const member = await this.o.writer.isMember({
      groupId: request.groupId,
      email: request.targetEmail,
    });
    if (member === undefined) {
      // Only ever held back by shadow mode, never sent: nothing to repair, whoever reads the group.
      if (!(await store.onlyHeldByShadow(request.id))) {
        await this.toCheck(request, 'held');
        return request;
      }
    } else if (!member) {
      const seat = await store.getSeat(request.groupId, request.targetEmail);
      // Out of the group, holding a seat or a member before the plugin's add.
      if (seat || reason === 'MEMBER_KEPT') {
        const how = await this.foundOut(request);
        if (how === 'unknown') {
          await this.toCheck(request, 'held');
          return request;
        }
        if (how === 'left') return this.recordRemoved(request, actor);
        if (how === 'not_ours' && seat) {
          await this.toCheck(request, 'removed_by_other');
          return this.recordRemoved(request, actor);
        }
        if (seat) {
          const marked = await this.locked(request.groupId, async ({ tx }) => {
            const r = await tx.getRequest(request.id);
            if (r?.status !== 'approved') return false;
            await tx.recordMembershipBefore(r.id, false);
            await this.markAddAttempt(tx, r);
            return true;
          });
          if (!marked) return this.reload(request.id);
        }
        const result = await this.write(
          'add',
          request,
          request.targetEmail,
          actor,
        );
        // Google will not have this account any more: it is out for good.
        if (result === 'refused') return this.recordRemoved(request, actor);
        if (result !== 'executed') {
          await this.toCheck(request, 'held');
          return request;
        }
        added = true;
      }
    }
    const { done, closed } = await this.locked(
      request.groupId,
      async ({ tx }) => {
        const r = await tx.getRequest(request.id);
        if (r?.status !== 'approved') {
          return { done: r ?? request, closed: false };
        }
        return {
          ...(await this.rejectBySystem(tx, r, reason, actor)),
          closed: true,
        };
      },
    );
    // Somebody else settled it between the add and the closing.
    if (!closed && added) return this.takeAddBack(request, actor);
    return done;
  }

  /**
   * What an account found out of the group is, when its removal is about to be closed. `left`: the directory says so,
   * it stays out (departure = taken back). `not_ours`: active, and the plugin never sent the removal, so somebody else
   * took it out: not put back (proposed). `put_back`: active, and a write of ours may have done it.
   */
  private async foundOut(
    removal: StoredRequest,
  ): Promise<'left' | 'unknown' | 'not_ours' | 'put_back'> {
    const activity = await this.o
      .activityOf(removal.targetEmail)
      .catch(() => 'unknown' as const);
    if (activity === 'inactive') return 'left';
    if (activity === 'unknown') return 'unknown';
    return (await this.o.store.removalWasSent(removal.id))
      ? 'put_back'
      : 'not_ours';
  }

  /**
   * Adds a removal to the list the administrators check, one run a day (`GET /v1/admin/jobs`, `looker-removals`):
   * `held`, it stays open and the account may be out of its group; `removed_by_other`, it was recorded.
   */
  private async toCheck(
    removal: StoredRequest,
    why: 'held' | 'removed_by_other',
  ) {
    const { store } = this.o;
    const [latest] = await store.listJobRuns(1, 'looker-removals');
    const today =
      latest && Date.now() - Date.parse(latest.startedAt) < DAY_MS
        ? latest
        : undefined;
    const listed = (today?.summary?.removals ?? []) as Array<{
      requestId: string;
      why: string;
    }>;
    if (listed.some(r => r.requestId === removal.id && r.why === why)) return;
    this.o.logger.warn(
      why === 'held'
        ? `Removal ${removal.id} stays open: check that the account is still in its group`
        : `Removal ${removal.id} recorded: somebody else had taken the account out of its group`,
    );
    await store.appendAudit({
      actor: 'system:revalidation',
      action: 'looker.removal.to_check',
      target: removal.targetEmail,
      dryRun: false,
      details: { groupId: removal.groupId, requestId: removal.id, why },
    });
    const removals = [
      ...listed,
      {
        account: removal.targetEmail,
        group: removal.groupId,
        requestId: removal.id,
        why,
      },
    ];
    const id =
      today?.id ?? (await store.startJobRun('looker-removals', 'schedule'));
    await store.finishJobRun(id, 'failed', {
      error: 'removals_to_check',
      count: removals.length,
      removals,
    });
  }

  /**
   * Adds the incoming user first, then removes the outgoing one: the team never loses the seat. The plan is
   * re-validated under the locks before the Cloud Identity `add` and again after it, before the incoming user is
   * seated: the outgoing user must still hold the seat, so the seat count never grows. If the seat was freed during
   * the `add` (the outgoing user revoked, and the queue may already have taken the seat), the replacement is rejected
   * by the system and the `add` is undone through a `revoke` request of the incoming user, retried until written.
   */
  private async completeReplacement(
    request: StoredRequest,
    actor: string,
  ): Promise<StoredRequest> {
    const incoming = request.targetEmail;
    const outgoing = request.replacedEmail!;
    const activity = await this.accountActivity(incoming);
    if (activity === 'unknown') return request;
    const check = await this.locked<BeforeAdd>(
      request.groupId,
      async ({ tx, group }) => {
        const r = await tx.getRequest(request.id);
        if (r?.status !== 'approved') return { done: r ?? request };
        if (await tx.getSeat(r.groupId, incoming)) return { added: r };
        const seats = await tx.listSeats({ groupId: r.groupId });
        const plan = planReplacement({
          requesterEmail: r.requesterEmail,
          requesterIsAdmin: true, // authorised when the request was accepted
          group,
          groupMembers: seats.map(s => s.userEmail),
          outgoingEmail: outgoing,
          incomingEmail: incoming,
          incomingActive: activity === 'active',
        });
        if (!plan.ok) return this.rejectBySystem(tx, r, plan.reason, actor);
        return {
          write: await this.markAddAttempt(tx, r),
          first: !r.addAttemptedAt,
        };
      },
    );
    if (check.done) {
      await this.completeUndo(check.done, check.undo, actor);
      return check.done;
    }
    if (check.write) {
      await this.lookBeforeAdd(request, check.first);
      const added = await this.write('add', request, incoming, actor);
      if (added === 'refused') return this.failBySystem(request, actor);
      if (added === 'skipped' && check.first) {
        await this.forgetAddAttempt(request.id);
      }
      if (added === 'retry') return this.takeBackIfClosed(request, actor);
      if (added !== 'executed') return request;
    }
    const { done, removal, undo } = await this.locked<{
      done: StoredRequest;
      removal?: StoredRequest;
      undo?: StoredRequest;
    }>(request.groupId, async ({ tx, group }) => {
      const r = await tx.getRequest(request.id);
      if (r?.status !== 'approved') {
        return {
          done: r ?? request,
          undo: r && (await this.takeBack(tx, r, actor)),
        };
      }
      if (!(await tx.getSeat(r.groupId, incoming))) {
        // Re-plan after the add: a seat freed meanwhile may already be someone else's.
        const seats = await tx.listSeats({ groupId: r.groupId });
        const plan = planReplacement({
          requesterEmail: r.requesterEmail,
          requesterIsAdmin: true,
          group,
          groupMembers: seats.map(s => s.userEmail),
          outgoingEmail: outgoing,
          incomingEmail: incoming,
          incomingActive: true, // checked before the add
        });
        if (!plan.ok) {
          return this.rejectBySystem(tx, r, plan.reason, actor);
        }
      }
      await this.seat(tx, r, incoming);
      const provisioned = await this.markProvisioned(tx, r, actor);
      // The outgoing user's removal is its own request, retried until written.
      const pending = await tx.listRequests({
        statuses: ['approved'],
        groupIds: [r.groupId],
        targetEmail: outgoing,
      });
      const existing = pending.find(p => p.requestType === 'revoke');
      // A removal filed before the replacement is now needed by it, whatever the activity says, and the person is told
      // they were replaced; a departed account has nobody to read.
      if (existing && !existing.undoes) {
        if ((await tx.removalCause(existing.id)) !== 'departure') {
          await tx.setRemovalCause(existing.id, 'replacement');
        }
      }
      const rev =
        existing ??
        (await this.insertRevoke(tx, {
          actor,
          target: outgoing,
          groupId: r.groupId,
          justification: `Replaced through request ${r.id}`,
          ticketRef: r.ticketRef,
          cause: 'replacement',
        }));
      return { done: provisioned, removal: rev };
    });
    await this.completeUndo(done, undo, actor);
    if (removal) {
      const after = await this.completeRevoke(removal, actor);
      if (after.status === 'approved') {
        this.o.logger.warn(
          `Replacement ${request.id}: the outgoing user is not removed yet; request ${removal.id} retries it`,
        );
        await this.o.store.appendAudit({
          actor,
          action: 'looker.replacement.remove_failed',
          target: outgoing,
          reason: request.justification,
          ticketRef: request.ticketRef,
          dryRun: false,
          details: {
            groupId: request.groupId,
            requestId: request.id,
            removalRequestId: removal.id,
          },
        });
      }
    }
    return done;
  }

  /** Whether an approved grant has waited longer than `approvedGrantMaxAge` for the directory (#39). */
  private tooOld(r: StoredRequest) {
    const days = this.o.config.governance.approvedGrantMaxAge;
    const since = r.confirmedAt ?? r.decidedAt ?? r.createdAt;
    return days > 0 && this.now().getTime() - Date.parse(since) > days * DAY_MS;
  }

  private async markProvisioned(
    tx: LookerStore,
    r: StoredRequest,
    actor: string,
  ): Promise<StoredRequest> {
    const done = await tx.transitionRequest(r.id, ['approved'], {
      status: 'provisioned',
      provisionedAt: this.iso(),
    });
    await this.auditRequest(tx, 'provision', actor, done);
    return done;
  }

  /**
   * Closes an approved request that can no longer be carried out, with the reason, and audits it. `undo` is the
   * removal to write when an add of this request may have landed.
   */
  private async rejectBySystem(
    tx: LookerStore,
    r: StoredRequest,
    reason: string,
    actor: string,
  ): Promise<{ done: StoredRequest; undo?: StoredRequest }> {
    const rejected = await tx.transitionRequest(r.id, ['approved'], {
      status: 'rejected',
      decisionReason: reason,
      decidedAt: this.iso(),
    });
    await this.auditRequest(
      tx,
      'reject',
      'system:revalidation',
      rejected,
      reason,
    );
    return { done: rejected, undo: await this.takeBack(tx, rejected, actor) };
  }

  /**
   * While an add is being taken back, the account gets no new grant: the removal, once written, would take the new
   * membership with it (#41).
   */
  private async refuseWhileRemovalPending(
    tx: LookerStore,
    groupId: string,
    targetEmail: string,
  ) {
    const pending = await tx.listRequests({
      statuses: ['approved'],
      groupIds: [groupId],
      targetEmail,
    });
    if (pending.some(r => r.undoes)) {
      throw new AccessError(
        'REMOVAL_PENDING',
        'A removal of this account from the group is still to be written; try again later',
      );
    }
  }

  /**
   * Looks, right before an add, whether the account is in the group already (#85): only one seen absent is ever taken
   * back. Once an add has been tried, finding the account proves nothing, since that add may have put it there.
   */
  private async lookBeforeAdd(request: StoredRequest, first?: boolean) {
    const present = await this.o.writer.isMember({
      groupId: request.groupId,
      email: request.targetEmail,
    });
    if (present === undefined || (present && !first)) return;
    await this.o.store.recordMembershipBefore(request.id, present);
  }

  /** Recorded before the add is sent: from here on, closing the request takes the membership back (#40). */
  private markAddAttempt(
    tx: LookerStore,
    r: StoredRequest,
  ): Promise<StoredRequest> {
    return tx.transitionRequest(r.id, ['approved'], {
      addAttemptedAt: r.addAttemptedAt ?? this.iso(),
    });
  }

  /** The add was skipped (shadow mode): nothing can have landed. */
  private async forgetAddAttempt(id: string) {
    try {
      await this.o.store.transitionRequest(id, ['approved'], {
        addAttemptedAt: null,
      });
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
    }
  }

  /** An `add` that answered an error may have landed, and its request been closed meanwhile (#40). */
  private async takeBackIfClosed(
    request: StoredRequest,
    actor: string,
  ): Promise<StoredRequest> {
    const { done, undo } = await this.locked(
      request.groupId,
      async ({ tx }) => {
        const r = await tx.getRequest(request.id);
        if (!r || r.status === 'approved') return { done: r ?? request };
        return { done: r, undo: await this.takeBack(tx, r, actor) };
      },
    );
    await this.completeUndo(done, undo, actor);
    return done;
  }

  /**
   * For a closed request whose add may have landed: the removal that takes it back, as a `revoke` request retried
   * until written, unless the account holds a seat or another approved request is about to give it one.
   */
  private async takeBack(
    tx: LookerStore,
    closed: StoredRequest,
    actor: string,
  ): Promise<StoredRequest | undefined> {
    if (!closed.addAttemptedAt) return undefined;
    const { groupId, targetEmail } = closed;
    if (await tx.getSeat(groupId, targetEmail)) return undefined;
    // Only a membership seen absent before the add is the plugin's to take back (#85).
    if (closed.wasMember !== false) {
      await this.auditRequest(tx, 'keep_member', actor, closed, undefined, {
        membershipBefore: closed.wasMember ? 'member' : 'unknown',
      });
      return undefined;
    }
    const pending = await tx.listRequests({
      statuses: ['approved'],
      groupIds: [groupId],
      targetEmail,
    });
    // A later request still waiting for its own write keeps the member, and inherits the attempt: closing it takes
    // the member back in its turn.
    const waiting = pending.filter(p => p.requestType !== 'revoke');
    if (waiting.length > 0) {
      for (const later of waiting) {
        await tx.transitionRequest(later.id, ['approved'], {
          addAttemptedAt: later.addAttemptedAt ?? closed.addAttemptedAt,
          // What the earlier request saw came before anything the later one can have seen.
          wasMember: closed.wasMember ?? later.wasMember,
        });
      }
      return undefined;
    }
    // A second removal beside a pending one is harmless; one already in flight may have left before the add landed.
    return this.insertRevoke(tx, {
      actor,
      target: targetEmail,
      groupId,
      justification: `Undo of request ${closed.id} (${
        closed.decisionReason ?? closed.status
      })`,
      ticketRef: closed.ticketRef,
      undoes: closed.id,
    });
  }

  /** Writes the removal of `takeBack` now; a failure is logged (and audited for a replacement) and retried. */
  private async completeUndo(
    request: StoredRequest,
    undo: StoredRequest | undefined,
    actor: string,
  ) {
    if (!undo) return;
    const after = await this.completeRevoke(undo, actor);
    if (after.status !== 'approved') return;
    this.o.logger.warn(
      `Request ${request.id}: the account is not removed yet; request ${undo.id} retries it`,
    );
    if (request.requestType !== 'replace') return;
    await this.o.store.appendAudit({
      actor,
      action: 'looker.replacement.undo_failed',
      target: request.targetEmail,
      reason: request.justification,
      ticketRef: request.ticketRef,
      dryRun: false,
      details: {
        groupId: request.groupId,
        requestId: request.id,
        removalRequestId: undo.id,
      },
    });
  }

  /**
   * Closes an approved request whose Cloud Identity write was refused for good (`TARGET_REFUSED`), audits it once,
   * logs it, and gives the seat freed to the head of the queue in the same transaction (spec §3.4). A grant or
   * replacement frees the seat it reserved. A revoke releases the seat it targeted too (operator decision of
   * 2026-12-09, `docs/DECISIONS.md` › `looker.email-format`), although the account may still be in the group: the
   * warning says to remove it by hand, and the seat count does not match the group until then. A request that already
   * left `approved` meanwhile is left as it is, with nothing logged or audited.
   */
  private async failBySystem(
    request: StoredRequest,
    actor: string,
  ): Promise<StoredRequest> {
    const { done, promoted, changed } = await this.locked(
      request.groupId,
      async ({ tx, tier }) => {
        const r = await tx.getRequest(request.id);
        if (r?.status !== 'approved')
          return { done: r ?? request, promoted: [], changed: false };
        // A grant releases the seat it reserved; a revoke the seat it targeted; a replacement held none.
        let seatReleased = r.requestType === 'grant';
        if (r.requestType === 'revoke') {
          const seat = await tx.getSeat(r.groupId, r.targetEmail);
          if (seat) await tx.updateMembership(seat.id, { status: 'reclaimed' });
          seatReleased = !!seat;
        }
        const failed = await tx.transitionRequest(r.id, ['approved'], {
          status: 'failed',
          decisionReason: 'TARGET_REFUSED',
          decidedAt: this.iso(),
        });
        await this.auditRequest(
          tx,
          'fail',
          'system:write',
          failed,
          'TARGET_REFUSED',
          { seatReleased },
        );
        return {
          done: failed,
          promoted: await this.promoteInTx(tx, tier, actor),
          changed: true,
        };
      },
    );
    if (changed) {
      this.o.logger.warn(
        `Request ${request.id}: Cloud Identity refused the ${
          request.requestType
        } for good (INVALID_REQUEST); request failed, ${
          request.requestType === 'revoke'
            ? 'seat released; the account may still be in the group: remove it by hand'
            : 'seat released'
        }`,
      );
    }
    await this.completeAll(promoted, 'system:queue');
    return done;
  }

  /**
   * One Cloud Identity write: `executed`; `skipped` (shadow mode, nothing sent); `retry` when it failed for now (the writer audited
   * the failure, the request stays approved); `refused` when gcp-core refused the request itself
   * (`INVALID_REQUEST`: checked before any call, so a retry can never succeed).
   */
  private async write(
    kind: 'add' | 'remove',
    request: StoredRequest,
    email: string,
    actor: string,
  ): Promise<'executed' | 'skipped' | 'retry' | 'refused'> {
    try {
      const op = {
        groupId: request.groupId,
        email,
        actor,
        reason: request.justification,
        ticketRef: request.ticketRef,
        details: { requestId: request.id },
      };
      const r = await (kind === 'add'
        ? this.o.writer.add(op)
        : this.o.writer.remove(op));
      return r.executed ? 'executed' : 'skipped';
    } catch (e) {
      if (isAuditAfterWriteError(e)) {
        // gcp-core: the write happened, only its audit row was not stored. Never retried (it would write twice).
        this.o.logger.error(
          `Request ${request.id}: Cloud Identity ${kind} write done, audit row lost; the request goes on`,
        );
        return 'executed';
      }
      if (isGcpCoreError(e) && e.code === 'INVALID_REQUEST') return 'refused';
      this.o.logger.warn(
        `Request ${request.id}: Cloud Identity ${kind} failed (${errorName(
          e,
        )}); it stays approved for a retry`,
      );
      return 'retry';
    }
  }

  // --- Internals: state ---

  /** Runs `fn` in a transaction holding the group's then the tier's lock. */
  private locked<R>(
    groupId: string,
    fn: (l: Locked) => Promise<R>,
  ): Promise<R> {
    return this.o.store.transaction(async tx => {
      const { group, tier } = await this.lockedGroup(tx, groupId);
      if (!group) throw new AccessError('UNKNOWN_GROUP');
      return fn({ tx, group, tier });
    });
  }

  /** The group and its tier, with their locks taken (group, then tier) when they exist. */
  private async lockedGroup(tx: LookerStore, groupId: string) {
    const group = await tx.getGroup(groupId);
    const tier = group ? this.o.config.tiers[group.roleTier] : undefined;
    if (group) await tx.lockGroup(group.id);
    if (tier) await tx.lockTier(tier.id);
    return { group, tier };
  }

  /**
   * Seats of a tier for the queue engine, read under the tier lock (every writer of seats and request statuses
   * holds it, so the reads are consistent): held seats plus approved grants not yet written, which keep their seat
   * reserved.
   */

  /** Promotes, inside the caller's locked transaction, the queued requests that have a seat now. */
  private async promoteInTx(
    tx: LookerStore,
    tier: TierPolicy | undefined,
    actor: string,
  ): Promise<StoredRequest[]> {
    if (!tier) return [];
    const ids = planPromotions(await seatState(tx, tier));
    const out: StoredRequest[] = [];
    for (const id of ids) {
      const r = await tx.transitionRequest(id, ['queued'], {
        status: 'approved',
        queuePosition: null,
        decidedAt: this.iso(),
      });
      await this.auditRequest(tx, 'promote', actor, r);
      out.push(r);
    }
    if (out.length) await this.renumberQueue(tx, tier);
    return out;
  }

  /** Rewrites the queue position of every queued request of the tier (1-based per group, FIFO). */
  private async renumberQueue(tx: LookerStore, tier: TierPolicy) {
    const { queue } = await seatState(tx, tier);
    const positions = computeQueuePositions(queue);
    for (const q of queue) {
      await tx.transitionRequest(q.requestId, ['queued'], {
        queuePosition: positions[q.requestId],
      });
    }
  }

  /** Records the seat of `email` for a request, unless one is already held (a sync may have recorded it). */
  private async seat(tx: LookerStore, request: StoredRequest, email: string) {
    if (await tx.getSeat(request.groupId, email)) return;
    const group = await tx.getGroup(request.groupId);
    await tx.insertMembership({
      userEmail: email,
      groupId: request.groupId,
      requestId: request.id,
      effectiveTier: group?.roleTier,
      source: 'portal',
      provisionedAt: this.iso(),
      status: 'active',
    });
  }

  // --- Internals: accounts ---

  /** The group a seat may be asked for; refuses an unknown or inactive one. */
  private async validateGroup(groupId: string): Promise<ManagedGroup> {
    const group = await this.o.store.getGroup(groupId);
    if (!group) throw new AccessError('UNKNOWN_GROUP');
    if (!group.active) throw new AccessError('GROUP_INACTIVE');
    if (!this.o.config.tiers[group.roleTier]) {
      throw new AccessError('UNKNOWN_TIER');
    }
    return group;
  }

  private assertAllowedDomain(email: string) {
    if (
      !isAllowedUserEmail(
        email,
        this.o.config.governance.allowedUserEmailDomains,
      )
    ) {
      throw new AccessError(
        'USER_DOMAIN_NOT_ALLOWED',
        'This account is outside the allowed e-mail domains',
      );
    }
  }

  /** Refuses a seat for an account that is inactive, or that the directory cannot confirm. */
  private async assertAccountMayHoldSeat(email: string) {
    const activity = await this.accountActivity(email);
    if (activity === 'inactive') throw inactiveAccount();
    if (activity === 'unknown') throw directoryUnavailable();
  }

  /** Directory activity; a directory that cannot be reached is `unknown`. */
  private async accountActivity(email: string): Promise<DirectoryActivity> {
    const activity = await this.lookUp(email);
    return activity === 'unreachable' ? 'unknown' : activity;
  }

  /** The domain rule applies first: an account outside the domains is never active. */
  private async lookUp(
    email: string,
  ): Promise<DirectoryActivity | 'unreachable'> {
    if (
      !isAllowedUserEmail(
        email,
        this.o.config.governance.allowedUserEmailDomains,
      )
    ) {
      return 'inactive';
    }
    try {
      return await this.o.activityOf(email);
    } catch (e) {
      this.o.logger.warn(`Directory lookup failed (${errorName(e)})`);
      return 'unreachable';
    }
  }

  private async auditRequest(
    tx: LookerStore,
    verb: string,
    actor: string,
    r: StoredRequest,
    reason?: string,
    details?: Record<string, unknown>,
  ) {
    await tx.appendAudit({
      actor,
      action: `looker.request.${verb}`,
      target: r.targetEmail,
      reason: reason ?? r.justification,
      ticketRef: r.ticketRef,
      dryRun: false,
      details: {
        groupId: r.groupId,
        requestId: r.id,
        requestType: r.requestType,
        status: r.status,
        ...(r.replacedEmail ? { replacedEmail: r.replacedEmail } : {}),
        ...details,
      },
    });
    await this.o.notify?.(tx, verb, r, reason, actor);
  }

  private async reload(id: string): Promise<StoredRequest> {
    return (await this.o.store.getRequest(id))!;
  }

  private iso() {
    return this.now().toISOString();
  }
}

function isManagerOf(group: ManagedGroup, email: string) {
  return !!group.managerEmail && normalizeEmail(group.managerEmail) === email;
}

function inactiveAccount() {
  return new AccessError(
    'TARGET_INACTIVE',
    'The directory reports this account as inactive',
  );
}

function directoryUnavailable() {
  return new AccessError(
    'UPSTREAM_UNAVAILABLE',
    'The directory could not confirm this account; try again later',
  );
}

/** The class name of an error, never its message (it may echo an upstream payload). */
function errorName(e: unknown): string {
  return e instanceof Error ? e.name : 'unknown error';
}
