import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { advisoryLockKeys } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  normalizeEmail,
  type DriftFindingType,
  type FindingsPlan,
  type ManagedGroup,
  type MembershipStatus,
  type RequestStatus,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { AuditEntry } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createLookerAuditLog } from './auditLog';
import { LOOKER_TABLES as T, SEAT_STATUSES } from './migrations';

/** A state transition or an insert lost a race, or would break a uniqueness rule (HTTP 409). @public */
export class ConflictError extends Error {
  readonly name = 'ConflictError';
}

/** @public */
export type RequestType = 'grant' | 'revoke' | 'replace';

/** An access request as persisted (spec §5.1 `access_requests`). Times are ISO 8601. @public */
export interface StoredRequest {
  id: string;
  requestType: RequestType;
  requesterEmail: string;
  targetEmail: string;
  replacedEmail?: string;
  groupId: string;
  justification?: string;
  ticketRef?: string;
  status: RequestStatus;
  approverEmail?: string;
  decisionReason?: string;
  queuePosition?: number;
  createdAt: string;
  /** When the request entered the waitlist (#38): the FIFO order key. Kept after it leaves the queue. */
  queuedAt?: string;
  decidedAt?: string;
  provisionedAt?: string;
  /** Last time the directory confirmed the account of an approved grant (#39). */
  confirmedAt?: string;
  /** When a Cloud Identity add of this request was first tried: it may have landed (#40). */
  addAttemptedAt?: string;
  /** On a removal that takes such an add back: the request it undoes. */
  undoes?: string;
  /** Whether the account was in the group before the first add (#85); absent: not known. */
  wasMember?: boolean;
}

/** @public */
export type NewRequest = Omit<StoredRequest, 'id'>;
/** Fields a transition may set. @public */
export type RequestPatch = Partial<
  Pick<
    StoredRequest,
    | 'status'
    | 'decidedAt'
    | 'provisionedAt'
    | 'queuedAt'
    | 'confirmedAt'
    | 'wasMember'
  >
> & {
  /** `null` clears the position (the request left the queue). */
  queuePosition?: number | null;
  /** `null`: nobody decided the request any more. */
  approverEmail?: string | null;
  /** `null` forgets the reason of an earlier decision. */
  decisionReason?: string | null;
  /** `null` forgets the attempt (the write was skipped). */
  addAttemptedAt?: string | null;
};

/** A seat or a former seat (spec §5.1 `memberships`). @public */
export interface StoredMembership {
  id: string;
  userEmail: string;
  groupId: string;
  requestId?: string;
  lookerUserId?: string;
  effectiveTier?: string;
  source: 'portal' | 'sync' | 'drift' | 'import';
  provisionedAt: string;
  lastLoginAt?: string;
  lastQueryAt?: string;
  queries30d?: number;
  idleDays?: number;
  /** When the activity of the seat was last read; absent: never read. */
  activityReadAt?: string;
  warn1SentAt?: string;
  warn2SentAt?: string;
  /** What the last warning promised. */
  warning?: WarningPromise;
  status: MembershipStatus;
}

/** What an inactivity warning told, kept so that nothing is done sooner or about another idleness. @public */
export interface WarningPromise {
  /** The last activity (or the day the seat was given) the warning is about. */
  idleSince: string;
  /** First day (YYYY-MM-DD, UTC) a removal may happen. */
  removalNotBefore: string;
  warn2Days: number;
  reclaimDays: number;
  /** A removal was due and the account could not be confirmed: warned once, not again while that lasts. */
  blocked?: boolean;
}

/** @public */
export type NewMembership = Omit<StoredMembership, 'id'>;
/** `null` clears what a new read no longer finds. @public */
export type MembershipPatch = Partial<
  Omit<
    StoredMembership,
    | 'id'
    | 'userEmail'
    | 'groupId'
    | 'lastLoginAt'
    | 'lastQueryAt'
    | 'queries30d'
    | 'warn1SentAt'
    | 'warn2SentAt'
    | 'warning'
  >
> & {
  warning?: WarningPromise | null;
  lastLoginAt?: string | null;
  lastQueryAt?: string | null;
  queries30d?: number | null;
  warn1SentAt?: string | null;
  warn2SentAt?: string | null;
};

/** @public */
export interface StoredFinding {
  id: number;
  key: string;
  env: string;
  type: DriftFindingType;
  subjectEmail: string;
  details: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** A message waiting in the outbox. @public */
export interface StoredNotice {
  id: number;
  event: string;
  requestId: string;
  recipient: string;
  vars: Record<string, any>;
  createdAt: string;
  attempts: number;
}

/** @public */
export interface JobRun {
  id: string;
  job: string;
  trigger: 'schedule' | 'manual';
  actor?: string;
  startedAt: string;
  finishedAt?: string;
  outcome: 'running' | 'succeeded' | 'failed' | 'skipped';
  summary?: Record<string, unknown>;
}

const iso = (v: unknown): string | undefined =>
  v === null || v === undefined
    ? undefined
    : new Date(v as string).toISOString();
const opt = <V>(v: V | null | undefined): V | undefined =>
  v === null ? undefined : v;
function json(v: unknown): any {
  if (v === null || v === undefined) return undefined;
  return typeof v === 'string' ? JSON.parse(v) : v;
}
/** Drops undefined values so an insert or a patch never writes them as NULL by accident. */
const defined = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const UNIQUE_VIOLATION = '23505'; // https://www.postgresql.org/docs/16/errcodes-appendix.html

async function uniqueAsConflict<R>(
  what: string,
  fn: () => Promise<R>,
): Promise<R> {
  try {
    return await fn();
  } catch (e) {
    if ((e as { code?: string }).code === UNIQUE_VIOLATION) {
      throw new ConflictError(`${what} already exists`);
    }
    throw e;
  }
}

function toGroup(r: any): ManagedGroup {
  return {
    id: r.id,
    env: r.env,
    domain: r.domain,
    ...(r.cost_center ? { costCenter: r.cost_center } : {}),
    ...(r.catalog_entity_ref ? { catalogEntityRef: r.catalog_entity_ref } : {}),
    roleTier: r.role_tier,
    groupEmail: r.group_email,
    ...(r.manager_email ? { managerEmail: r.manager_email } : {}),
    preApproved: !!r.pre_approved,
    ...(r.seat_cap !== null && r.seat_cap !== undefined
      ? { seatCap: Number(r.seat_cap) }
      : {}),
    active: !!r.active,
  };
}

function toRequest(r: any): StoredRequest {
  return JSON.parse(
    JSON.stringify({
      id: r.id,
      requestType: r.request_type,
      requesterEmail: r.requester_email,
      targetEmail: r.target_email,
      replacedEmail: opt(r.replaced_email),
      groupId: r.group_id,
      justification: opt(r.justification),
      ticketRef: opt(r.ticket_ref),
      status: r.status,
      approverEmail: opt(r.approver_email),
      decisionReason: opt(r.decision_reason),
      queuePosition: opt(r.queue_position),
      createdAt: iso(r.created_at),
      queuedAt: iso(r.queued_at),
      decidedAt: iso(r.decided_at),
      provisionedAt: iso(r.provisioned_at),
      confirmedAt: iso(r.confirmed_at),
      addAttemptedAt: iso(r.add_attempted_at),
      undoes: opt(r.undoes),
      wasMember: opt(r.was_member),
    }),
  );
}

const requestColumns = (
  p: Partial<
    Omit<
      StoredRequest,
      'queuePosition' | 'addAttemptedAt' | 'approverEmail' | 'decisionReason'
    >
  > & {
    approverEmail?: string | null;
    decisionReason?: string | null;
    queuePosition?: number | null;
    addAttemptedAt?: string | null;
  },
) =>
  defined({
    request_type: p.requestType,
    requester_email: p.requesterEmail && normalizeEmail(p.requesterEmail),
    target_email: p.targetEmail && normalizeEmail(p.targetEmail),
    replaced_email: p.replacedEmail && normalizeEmail(p.replacedEmail),
    group_id: p.groupId,
    justification: p.justification,
    ticket_ref: p.ticketRef,
    status: p.status,
    approver_email:
      p.approverEmail === null
        ? null
        : p.approverEmail && normalizeEmail(p.approverEmail),
    decision_reason: p.decisionReason,
    queue_position: p.queuePosition,
    created_at: p.createdAt,
    queued_at: p.queuedAt,
    decided_at: p.decidedAt,
    provisioned_at: p.provisionedAt,
    confirmed_at: p.confirmedAt,
    add_attempted_at: p.addAttemptedAt,
    undoes: p.undoes,
    was_member: p.wasMember,
  });

function toMembership(r: any): StoredMembership {
  return JSON.parse(
    JSON.stringify({
      id: r.id,
      userEmail: r.user_email,
      groupId: r.group_id,
      requestId: opt(r.request_id),
      lookerUserId: opt(r.looker_user_id),
      effectiveTier: opt(r.effective_tier),
      source: r.source,
      provisionedAt: iso(r.provisioned_at),
      lastLoginAt: iso(r.last_login_at),
      lastQueryAt: iso(r.last_query_at),
      queries30d: opt(r.queries_30d),
      idleDays: opt(r.idle_days),
      activityReadAt: iso(r.activity_read_at),
      warn1SentAt: iso(r.warn1_sent_at),
      warning: r.warning_json ? json(r.warning_json) : undefined,
      warn2SentAt: iso(r.warn2_sent_at),
      status: r.status,
    }),
  );
}

/** What a job summary holds, besides counts, that names nobody: codes, environment names and their counts. */
const NAMELESS = [
  'error',
  'reason',
  'environments',
  'notReached',
  'offboarding',
];

/** Pieces of a list small enough for one query. */
const toNotice = (r: any): StoredNotice => ({
  id: Number(r.id),
  event: r.event,
  requestId: r.request_id,
  recipient: r.recipient,
  vars: json(r.vars_json),
  createdAt: iso(r.created_at)!,
  attempts: Number(r.attempts),
});

// Small enough that building one query does not keep the process busy: the hand is given back between batches.
function chunked<T>(list: readonly T[], size = 1000): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) =>
    list.slice(i * size, (i + 1) * size),
  );
}

const membershipColumns = (
  p: Partial<
    Omit<
      StoredMembership,
      | 'lastLoginAt'
      | 'lastQueryAt'
      | 'queries30d'
      | 'warn1SentAt'
      | 'warn2SentAt'
      | 'warning'
    >
  > &
    Pick<
      MembershipPatch,
      | 'lastLoginAt'
      | 'lastQueryAt'
      | 'queries30d'
      | 'warn1SentAt'
      | 'warn2SentAt'
      | 'warning'
    >,
) =>
  defined({
    user_email: p.userEmail && normalizeEmail(p.userEmail),
    group_id: p.groupId,
    request_id: p.requestId,
    looker_user_id: p.lookerUserId,
    effective_tier: p.effectiveTier,
    source: p.source,
    provisioned_at: p.provisionedAt,
    last_login_at: p.lastLoginAt,
    last_query_at: p.lastQueryAt,
    queries_30d: p.queries30d,
    idle_days: p.idleDays,
    activity_read_at: p.activityReadAt,
    warn1_sent_at: p.warn1SentAt,
    warn2_sent_at: p.warn2SentAt,
    warning_json: p.warning && JSON.stringify(p.warning),
    ...(p.warning === null ? { warning_json: null } : {}),
    status: p.status,
  });

/**
 * Typed access to the plugin's PostgreSQL tables. Every state change of a request is a conditional update, so two
 * concurrent deciders cannot both win (the loser gets a `ConflictError`). The audit log is not here: it is
 * append-only and lives in `createLookerAuditLog`.
 *
 * @public
 */
export class LookerStore {
  constructor(private readonly db: Knex) {}

  /** Runs `fn` in one transaction: everything it writes commits together or not at all. */
  async transaction<R>(fn: (store: LookerStore) => Promise<R>): Promise<R> {
    return this.db.transaction(trx => fn(new LookerStore(trx)));
  }

  /**
   * Takes the transaction-level advisory lock of a group (released at commit or rollback), so decisions that read
   * then write the group's seats and queue never interleave. Call it inside `transaction()`. Keys: gcp-core
   * `advisoryLockKeys`; function: `pg_advisory_xact_lock(int, int)`
   * (https://www.postgresql.org/docs/16/functions-admin.html#FUNCTIONS-ADVISORY-LOCKS).
   */
  async lockGroup(groupId: string): Promise<void> {
    await this.xactLock(`looker-core-admin:group:${groupId}`);
  }

  /**
   * Same lock, for a whole tier: seat decisions read the tier's global cap across its groups, so they take it.
   * Order when both are needed: group, then tier.
   */
  async lockTier(tierId: string): Promise<void> {
    await this.xactLock(`looker-core-admin:tier:${tierId}`);
  }

  private async xactLock(name: string): Promise<void> {
    const [a, b] = advisoryLockKeys(name);
    await this.db.raw('select pg_advisory_xact_lock(?, ?)', [a, b]);
  }

  /**
   * Appends an audit row through this store's connection: inside `transaction()`, the row commits or rolls back with
   * the state change it records (spec §7.1, no state change without its audit row).
   */
  /** How many audit rows of `action` name `target` in the group since `since`. */
  async countAudit(
    action: string,
    target: string,
    since: string,
    groupId: string,
  ): Promise<number> {
    const row = await this.db(T.audit)
      .where({ action, target, group_id: groupId })
      .where('occurred_at', '>=', since)
      .count({ n: '*' })
      .first();
    return Number(row?.n ?? 0);
  }

  /** Whether a removal of this account from this group was held back by shadow mode since `since`. */
  async wasHeldByShadow(
    target: string,
    groupId: string,
    since: string,
  ): Promise<boolean> {
    const row = await this.db(T.audit)
      .where({
        action: 'looker.membership.remove',
        target: normalizeEmail(target),
        group_id: groupId,
        dry_run: true,
      })
      .where('occurred_at', '>=', since)
      .first();
    return !!row;
  }

  /** Whether every removal write of this request was held back by shadow mode: nothing was ever sent. */
  async onlyHeldByShadow(requestId: string): Promise<boolean> {
    const rows = await this.db(T.audit)
      .whereIn('action', [
        'looker.membership.remove',
        'looker.membership.remove_sending',
      ])
      .whereRaw("details_json->>'requestId' = ?", [requestId])
      .select('dry_run');
    return rows.length > 0 && rows.every(r => !!r.dry_run);
  }

  /** Whether a removal write of this request was ever sent to Google, whatever it answered. */
  async removalWasSent(requestId: string): Promise<boolean> {
    const row = await this.db(T.audit)
      .whereIn('action', [
        'looker.membership.remove',
        'looker.membership.remove_sending',
      ])
      .where({ dry_run: false })
      .whereRaw("details_json->>'requestId' = ?", [requestId])
      .first();
    return !!row;
  }

  async appendAudit(entry: AuditEntry): Promise<void> {
    await createLookerAuditLog(this.db).append(entry);
  }

  // --- Managed groups (registry, seeded from configuration) ---

  /** Upserts the configured groups; a group no longer configured is kept (history) but marked inactive. */
  async syncManagedGroups(groups: readonly ManagedGroup[]): Promise<void> {
    await this.db.transaction(async trx => {
      for (const g of groups) {
        const row = {
          id: g.id,
          env: g.env,
          domain: g.domain,
          cost_center: g.costCenter ?? null,
          catalog_entity_ref: g.catalogEntityRef ?? null,
          role_tier: g.roleTier,
          group_email: normalizeEmail(g.groupEmail),
          manager_email: g.managerEmail ? normalizeEmail(g.managerEmail) : null,
          pre_approved: g.preApproved,
          seat_cap: g.seatCap ?? null,
          active: g.active,
        };
        await trx(T.groups).insert(row).onConflict('id').merge();
      }
      const ids = groups.map(g => g.id);
      const stale = trx(T.groups).update({ active: false });
      await (ids.length ? stale.whereNotIn('id', ids) : stale);
    });
  }

  async getGroup(id: string): Promise<ManagedGroup | undefined> {
    const r = await this.db(T.groups).where({ id }).first();
    return r ? toGroup(r) : undefined;
  }

  async listGroups(filter: {
    env?: string;
    domain?: string;
    catalogEntityRef?: string;
    activeOnly?: boolean;
  }): Promise<ManagedGroup[]> {
    const q = this.db(T.groups).orderBy('id');
    if (filter.env) q.where('env', filter.env);
    if (filter.domain) q.where('domain', filter.domain);
    if (filter.catalogEntityRef)
      q.where('catalog_entity_ref', filter.catalogEntityRef);
    if (filter.activeOnly) q.where('active', true);
    return (await q).map(toGroup);
  }

  // --- Access requests ---

  async insertRequest(r: NewRequest): Promise<StoredRequest> {
    const [row] = await this.db(T.requests)
      .insert({ id: randomUUID(), ...requestColumns(r) })
      .returning('*');
    return toRequest(row);
  }

  async getRequest(id: string): Promise<StoredRequest | undefined> {
    const r = await this.db(T.requests).where({ id }).first();
    return r ? toRequest(r) : undefined;
  }

  /**
   * Moves a request from one of `from` to the patch, atomically: the row is updated only if its status is still one
   * of `from` (PostgreSQL re-checks the condition after a concurrent update commits). Throws `ConflictError` otherwise.
   */
  async transitionRequest(
    id: string,
    from: readonly RequestStatus[],
    patch: RequestPatch,
  ): Promise<StoredRequest> {
    const [row] = await this.db(T.requests)
      .where({ id })
      .whereIn('status', from)
      .update(requestColumns(patch))
      .returning('*');
    if (!row)
      throw new ConflictError(`request is not in status ${from.join(' or ')}`);
    return toRequest(row);
  }

  /** Records what the group held before an add, whatever became of the request meanwhile. */
  /** Why a removal was filed (#17); undefined for one filed before this was kept. */
  async removalCause(id: string): Promise<string | undefined> {
    const row = await this.db(T.requests).where({ id }).first('removal_cause');
    return opt(row?.removal_cause) as string | undefined;
  }

  async setRemovalCause(id: string, cause: string): Promise<void> {
    await this.db(T.requests).where({ id }).update({ removal_cause: cause });
  }

  async recordMembershipBefore(id: string, wasMember: boolean): Promise<void> {
    await this.db(T.requests).where({ id }).update({ was_member: wasMember });
  }

  /** Requests by creation time, then id (the waitlist order itself is the engine's: queue entry time, #38). */
  async listRequests(filter: {
    statuses?: readonly RequestStatus[];
    groupIds?: readonly string[];
    /** Environment of the request's group. */
    env?: string;
    /** Requester or target. */
    involving?: string;
    targetEmail?: string;
  }): Promise<StoredRequest[]> {
    const q = this.db(T.requests).orderBy([
      { column: 'created_at', order: 'asc' },
      { column: 'id', order: 'asc' },
    ]);
    if (filter.statuses) q.whereIn('status', filter.statuses);
    if (filter.groupIds) q.whereIn('group_id', filter.groupIds);
    if (filter.env) {
      q.whereIn(
        'group_id',
        this.db(T.groups).select('id').where('env', filter.env),
      );
    }
    if (filter.targetEmail)
      q.where('target_email', normalizeEmail(filter.targetEmail));
    if (filter.involving) {
      const e = normalizeEmail(filter.involving);
      q.where(w => w.where('requester_email', e).orWhere('target_email', e));
    }
    return (await q).map(toRequest);
  }

  // --- Memberships (seats) ---

  /** Inserts a seat; a second seat for the same user and group throws `ConflictError`. */
  async insertMembership(m: NewMembership): Promise<StoredMembership> {
    return uniqueAsConflict('a seat for this user in this group', async () => {
      const [row] = await this.db(T.memberships)
        .insert({ id: randomUUID(), ...membershipColumns(m) })
        .returning('*');
      return toMembership(row);
    });
  }

  async updateMembership(
    id: string,
    patch: MembershipPatch,
  ): Promise<StoredMembership> {
    const [row] = await this.db(T.memberships)
      .where({ id })
      .update(membershipColumns(patch))
      .returning('*');
    if (!row) throw new ConflictError('membership not found');
    return toMembership(row);
  }

  /** Forgets a seat that should not have been recorded (an import undone). */
  async deleteMembership(id: string): Promise<void> {
    await this.db(T.memberships).where({ id }).delete();
  }

  /** The seat the user holds in the group, if any. */
  async getSeat(
    groupId: string,
    userEmail: string,
  ): Promise<StoredMembership | undefined> {
    const r = await this.db(T.memberships)
      .where({ group_id: groupId, user_email: normalizeEmail(userEmail) })
      .whereIn('status', SEAT_STATUSES)
      .first();
    return r ? toMembership(r) : undefined;
  }

  /** Seats (statuses that hold a licence), optionally filtered. */
  /** Writes only if the seat is still as it was read: one given up or removed meanwhile is left as it is. */
  async updateSeatIfUnchanged(
    read: StoredMembership,
    patch: MembershipPatch,
  ): Promise<boolean> {
    const q = this.db(T.memberships).where({
      id: read.id,
      status: read.status,
    });
    for (const [column, value] of [
      ['warn1_sent_at', read.warn1SentAt],
      ['warn2_sent_at', read.warn2SentAt],
    ] as const) {
      if (value) q.where(column, value);
      else q.whereNull(column);
    }
    return (await q.update(membershipColumns(patch))) === 1;
  }

  async listSeats(filter: {
    groupId?: string;
    userEmail?: string;
  }): Promise<StoredMembership[]> {
    const q = this.db(T.memberships)
      .whereIn('status', SEAT_STATUSES)
      .orderBy('provisioned_at');
    if (filter.groupId) q.where('group_id', filter.groupId);
    if (filter.userEmail)
      q.where('user_email', normalizeEmail(filter.userEmail));
    return (await q).map(toMembership);
  }

  // --- Sightings and jobs ---

  /**
   * Records who a group holds now and returns when each was first seen: a member gone is forgotten, so that coming
   * back starts over.
   */
  async recordSightings(
    groupId: string,
    members: readonly string[],
    at: string,
  ): Promise<Map<string, string>> {
    const emails = [...new Set(members.map(normalizeEmail))];
    const now = new Set(emails);
    const before = await this.db(T.sightings)
      .where('group_id', groupId)
      .select('user_email');
    const gone = before.map(r => r.user_email).filter(e => !now.has(e));
    // In pieces: PostgreSQL takes 65,535 values in one query, a group can hold more.
    for (const some of chunked(gone)) {
      await this.db(T.sightings)
        .where('group_id', groupId)
        .whereIn('user_email', some)
        .delete();
    }
    for (const some of chunked(emails)) {
      await this.db(T.sightings)
        .insert(
          some.map(user_email => ({
            group_id: groupId,
            user_email,
            first_seen_at: at,
            last_seen_at: at,
          })),
        )
        .onConflict(['group_id', 'user_email'])
        .merge(['last_seen_at']);
    }
    const rows = await this.db(T.sightings).where('group_id', groupId);
    return new Map(rows.map(r => [r.user_email, iso(r.first_seen_at)!]));
  }

  /** Who the groups held at their last read. */
  async listSightings(): Promise<
    Array<{ groupId: string; userEmail: string; lastSeenAt: string }>
  > {
    const rows = await this.db(T.sightings);
    return rows.map(r => ({
      groupId: r.group_id,
      userEmail: r.user_email,
      lastSeenAt: iso(r.last_seen_at)!,
    }));
  }

  /** The latest runs of `job`, or of each job: none hides another. Newest first. */
  async listJobRuns(limit = 20, job?: string): Promise<JobRun[]> {
    const jobs = job
      ? [job]
      : (await this.db(T.jobRuns).distinct('job')).map(r => String(r.job));
    const rows = [];
    for (const name of jobs) {
      rows.push(
        ...(await this.db(T.jobRuns)
          .where('job', name)
          .orderBy('started_at', 'desc')
          .limit(limit)),
      );
    }
    rows.sort((a, b) => Number(b.started_at) - Number(a.started_at));
    return Promise.all(rows.map(r => this.getJobRun(r.id))) as Promise<
      JobRun[]
    >;
  }

  /** The messages that keep failing: a mail provider that is down. */
  async failingNoticeRecipients(attempts: number): Promise<string[]> {
    const rows = await this.db(T.outbox)
      .whereNull('done_at')
      .where('attempts', '>=', attempts)
      .select('recipient');
    return rows.map(r => r.recipient as string);
  }

  /**
   * Deletes the runs started before `before`: their summaries may name people. The last run of each job is kept,
   * however old, without what names somebody.
   */
  async purgeJobRuns(before: Date): Promise<void> {
    const latest = (
      await this.db(T.jobRuns)
        .distinctOn('job')
        .whereNot('outcome', 'skipped')
        .select('id')
        .orderBy([{ column: 'job' }, { column: 'started_at', order: 'desc' }])
    ).map(r => r.id);
    await this.db(T.jobRuns)
      .where('started_at', '<', before)
      .whereNotIn('id', latest)
      .delete();
    // The kept ones older than the retention keep their counts and codes only.
    const old = await this.db(T.jobRuns).where('started_at', '<', before);
    for (const run of old) {
      const kept = Object.entries(json(run.summary_json) ?? {}).filter(
        ([key, value]) =>
          typeof value === 'number' ||
          typeof value === 'boolean' ||
          NAMELESS.includes(key),
      );
      await this.db(T.jobRuns)
        .where({ id: run.id })
        .update({
          actor: null,
          summary_json: JSON.stringify(Object.fromEntries(kept)),
        });
    }
  }

  /** Runs still `running` while their lock is free died with their process. */
  async closeInterruptedRuns(job: string, except?: string): Promise<void> {
    const running = this.db(T.jobRuns).where({ job, outcome: 'running' });
    if (except) running.whereNot({ id: except });
    await running.update({
      outcome: 'failed',
      finished_at: new Date().toISOString(),
      summary_json: JSON.stringify({ error: 'interrupted' }),
    });
  }

  // --- Notification outbox ---

  /** Queues one message; the same event, request and recipient is queued once. */
  async enqueueNotice(notice: {
    event: string;
    requestId: string;
    recipient: string;
    vars: Record<string, unknown>;
    at: string;
  }): Promise<void> {
    await this.db(T.outbox)
      .insert({
        event: notice.event,
        request_id: notice.requestId,
        recipient: normalizeEmail(notice.recipient),
        vars_json: JSON.stringify(notice.vars),
        created_at: notice.at,
        next_attempt_at: notice.at,
      })
      .onConflict(['event', 'request_id', 'recipient'])
      .ignore();
  }

  /**
   * Queues a message that can be true again later (a warning taken back a second time): the earlier one of the same
   * event, subject and recipient is replaced. `notBefore` holds it.
   */
  async enqueueAgain(notice: {
    event: string;
    requestId: string;
    recipient: string;
    vars: Record<string, unknown>;
    at: string;
    notBefore?: string;
  }): Promise<void> {
    await this.db(T.outbox)
      .insert({
        event: notice.event,
        request_id: notice.requestId,
        recipient: normalizeEmail(notice.recipient),
        vars_json: JSON.stringify(notice.vars),
        created_at: notice.at,
        next_attempt_at: notice.notBefore ?? notice.at,
        attempts: 0,
        done_at: null,
        outcome: null,
      })
      .onConflict(['event', 'request_id', 'recipient'])
      .merge();
  }

  /** Releases the held messages of an event that were never tried. */
  async releaseNotices(event: string, at: string): Promise<void> {
    await this.db(T.outbox)
      .where({ event, attempts: 0 })
      .whereNull('done_at')
      .where('next_attempt_at', '>', at)
      .update({ next_attempt_at: at });
  }

  /** Every message of an event due, or held and never tried, for one recipient, however many: one summary. */
  async noticesWaiting(
    event: string,
    recipient: string,
    now: string,
  ): Promise<StoredNotice[]> {
    const rows = await this.db(T.outbox)
      .where({ event, recipient })
      .whereNull('done_at')
      .where(row =>
        row.where('next_attempt_at', '<=', now).orWhere('attempts', 0),
      )
      .orderBy('id');
    return rows.map(toNotice);
  }

  /** What is due, oldest first, but for the `last` events: those go after everything else. */
  async dueNotices(
    now: string,
    last: readonly string[] = [],
    limit = 100,
  ): Promise<StoredNotice[]> {
    const due = () =>
      this.db(T.outbox)
        .whereNull('done_at')
        .where('next_attempt_at', '<=', now)
        .orderBy('id');
    const first = await due()
      .whereNotIn('event', [...last])
      .limit(limit);
    const rows =
      first.length < limit
        ? first.concat(
            await due()
              .whereIn('event', [...last])
              .limit(limit - first.length),
          )
        : first;
    return rows.map(toNotice);
  }

  /** Takes a message for one attempt and dates the next; false when another instance has it. */
  async claimNotice(
    id: number,
    now: string,
    nextAttemptAt: string,
  ): Promise<boolean> {
    const taken = await this.db(T.outbox)
      .where({ id })
      .whereNull('done_at')
      .where(row =>
        row.where('next_attempt_at', '<=', now).orWhere('attempts', 0),
      )
      .update({
        attempts: this.db.raw('attempts + 1'),
        next_attempt_at: nextAttemptAt,
      });
    return taken === 1;
  }

  /**
   * Forgets the messages queued before `before`, sent or not: they hold an address. Those of a request still open are
   * kept: they say who was told what.
   */
  async purgeNotices(before: string): Promise<void> {
    await this.db(T.outbox)
      .where('created_at', '<', before)
      .whereNotIn(
        'request_id',
        this.db(T.requests)
          .whereIn('status', ['pending_approval', 'queued', 'approved'])
          .select('id'),
      )
      .delete();
  }

  /** The messages of one request, oldest first. */
  async noticesOf(
    requestId: string,
  ): Promise<Array<{ event: string; recipient: string; outcome?: string }>> {
    const rows = await this.db(T.outbox)
      .where('request_id', requestId)
      .orderBy('id');
    return rows.map(r => ({
      event: r.event,
      recipient: r.recipient,
      outcome: opt(r.outcome),
    }));
  }

  /** The requests that wait for a decision and of which no approver was told, nor is about to be. */
  async requestsWaitingUnheard(): Promise<string[]> {
    const asked = () =>
      this.db(T.outbox).where('event', 'requestReceived').select('request_id');
    const rows = await this.db(T.requests)
      .where('status', 'pending_approval')
      .whereIn('id', asked())
      .whereNotIn(
        'id',
        asked().where(q => q.whereNull('done_at').orWhere('outcome', 'sent')),
      )
      .orderBy('created_at')
      .select('id');
    return rows.map(r => String(r.id));
  }

  async finishNotice(id: number, outcome: string, at: string): Promise<void> {
    await this.db(T.outbox).where({ id }).update({ outcome, done_at: at });
  }

  // --- Drift findings ---

  async listOpenFindings(env?: string): Promise<StoredFinding[]> {
    const q = this.db(T.drift).whereNull('resolved_at').orderBy('finding_key');
    if (env) q.where('env', env);
    return (await q).map(r => ({
      id: Number(r.id),
      key: r.finding_key,
      env: r.env,
      type: r.finding_type,
      subjectEmail: r.subject_email,
      details: json(r.details_json) ?? {},
      firstSeenAt: iso(r.first_seen_at)!,
      lastSeenAt: iso(r.last_seen_at)!,
    }));
  }

  /** Applies a `reconcileFindings` plan of one environment, in one transaction. */
  async applyFindingsPlan(
    env: string,
    plan: FindingsPlan,
    now: string,
  ): Promise<void> {
    await this.db.transaction(async trx => {
      for (const some of chunked(plan.toOpen)) {
        await trx(T.drift).insert(
          some.map(f => ({
            finding_key: f.key,
            env,
            finding_type: f.type,
            subject_email: normalizeEmail(f.subjectEmail),
            details_json: JSON.stringify(f.details),
            first_seen_at: now,
            last_seen_at: now,
          })),
        );
      }
      const open = () =>
        trx(T.drift).where('env', env).whereNull('resolved_at');
      for (const some of chunked(plan.toRefresh)) {
        await open().whereIn('finding_key', some).update({ last_seen_at: now });
      }
      for (const some of chunked(plan.toResolve)) {
        await open().whereIn('finding_key', some).update({ resolved_at: now });
      }
    });
  }

  /** Records on the open departures of these accounts what was read, and since when it says inactive. */
  async markDepartureReadings(
    env: string,
    emails: readonly string[],
    reading: { inactive: boolean; since?: string },
  ): Promise<void> {
    for (const some of chunked(emails)) {
      await this.db(T.drift)
        .where({ env, finding_type: 'departed_user' })
        .whereNull('resolved_at')
        .whereIn('subject_email', some.map(normalizeEmail))
        .update({ details_json: JSON.stringify(reading) });
    }
  }

  // --- Job runs ---

  /** Takes the lists, which hold names, out of the finished runs of a job; only those finished before `before`. */
  async forgetRunLists(job: string, before?: Date): Promise<void> {
    const finished = this.db(T.jobRuns)
      .where({ job })
      .whereNot({ outcome: 'running' });
    if (before) finished.where('finished_at', '<', before);
    for (const run of await finished) {
      const { preview, unmatched, ...kept } = json(run.summary_json) ?? {};
      if (!preview && !unmatched) continue;
      await this.db(T.jobRuns)
        .where({ id: run.id })
        .update({ summary_json: JSON.stringify(kept) });
    }
  }

  /** Says of the finished runs of a job that what they did was undone. */
  async markRunsUndone(job: string): Promise<void> {
    const finished = await this.db(T.jobRuns)
      .where({ job })
      .whereNot({ outcome: 'running' });
    for (const run of finished) {
      await this.db(T.jobRuns)
        .where({ id: run.id })
        .update({
          summary_json: JSON.stringify({
            ...json(run.summary_json),
            undone: true,
          }),
        });
    }
  }

  async startJobRun(
    job: string,
    trigger: JobRun['trigger'],
    actor?: string,
  ): Promise<string> {
    const id = randomUUID();
    await this.db(T.jobRuns).insert({
      id,
      job,
      trigger,
      actor: actor ? normalizeEmail(actor) : null,
      started_at: new Date().toISOString(),
      outcome: 'running',
    });
    return id;
  }

  async finishJobRun(
    id: string,
    outcome: Exclude<JobRun['outcome'], 'running'>,
    summary?: Record<string, unknown>,
  ): Promise<void> {
    await this.db(T.jobRuns)
      .where({ id })
      .update({
        outcome,
        finished_at: new Date().toISOString(),
        summary_json: summary ? JSON.stringify(summary) : null,
      });
  }

  async getJobRun(id: string): Promise<JobRun | undefined> {
    const r = await this.db(T.jobRuns).where({ id }).first();
    if (!r) return undefined;
    return JSON.parse(
      JSON.stringify({
        id: r.id,
        job: r.job,
        trigger: r.trigger,
        actor: opt(r.actor),
        startedAt: iso(r.started_at),
        finishedAt: iso(r.finished_at),
        outcome: r.outcome,
        summary: json(r.summary_json),
      }),
    );
  }
}
