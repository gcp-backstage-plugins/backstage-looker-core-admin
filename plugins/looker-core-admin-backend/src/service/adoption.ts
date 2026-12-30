/**
 * Takes over who already has access (#112, owner's decision): an administrator reads who is in the managed groups
 * without a seat, confirms that list, and each gets a seat in the plugin. Google is only read: nothing is written
 * there, so it works in shadow mode. Direct members only, as the rest of the plugin reads the groups.
 */
import { createHash } from 'node:crypto';
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { CloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  isAllowedUserEmail,
  normalizeEmail,
  type AdoptionLeftOut,
  type AdoptionPreview,
  type AdoptionScope,
  type LookerCoreAdminConfig,
  type ManagedGroup,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { LookerStore } from '../database/LookerStore';
import type { DirectoryActivity } from './AccessService';
import { seatState } from './demand';

/** Accounts asked of the directory at the same time. */
const LOOKUPS_IN_PARALLEL = 10;

export interface AdoptionDeps {
  store: LookerStore;
  config: LookerCoreAdminConfig;
  groupsClient: Pick<CloudIdentityGroupsClient, 'listMembers'>;
  activityOf: (email: string) => Promise<DirectoryActivity>;
  logger: LoggerService;
  now?: () => Date;
}

type Member = { groupId: string; email: string };

const key = (m: Member) => `${m.groupId}\t${m.email}`;
const byKey = (a: Member, b: Member) => (key(a) < key(b) ? -1 : 1);

/** Names the list an administrator read, so that only that one is imported. */
const digestOf = (members: Member[]) =>
  createHash('sha256').update(members.map(key).join('\n')).digest('hex');

/** Who has a seat already, or an open request that will settle theirs. */
async function taken(store: LookerStore) {
  const seated = new Set(
    (await store.listSeats({})).map(s => `${s.groupId}\t${s.userEmail}`),
  );
  const asked = new Map<string, 'request_open' | 'removal_pending'>();
  for (const r of await store.listRequests({
    statuses: ['pending_approval', 'approved', 'queued'],
  })) {
    asked.set(
      `${r.groupId}\t${r.targetEmail}`,
      r.requestType === 'revoke' ? 'removal_pending' : 'request_open',
    );
  }
  return { seated, asked };
}

export function createAdoption(o: AdoptionDeps) {
  const now = o.now ?? (() => new Date());

  const groupsIn = async (scope: AdoptionScope, store = o.store) =>
    (await store.listGroups({ activeOnly: true }))
      .filter(
        g =>
          (!scope.env || g.env === scope.env) &&
          (!scope.tier || g.roleTier === scope.tier) &&
          !!o.config.tiers[g.roleTier],
      )
      .sort((a, b) => (a.id < b.id ? -1 : 1));

  async function directory(emails: string[]) {
    const queue = [...new Set(emails)];
    const known = new Map<string, DirectoryActivity>();
    const worker = async () => {
      for (let e = queue.pop(); e; e = queue.pop()) {
        known.set(e, await o.activityOf(e).catch(() => 'unknown' as const));
      }
    };
    await Promise.all(Array.from({ length: LOOKUPS_IN_PARALLEL }, worker));
    return known;
  }

  async function figures(groups: ManagedGroup[], members: Member[]) {
    const count = (ids: string[]) =>
      members.filter(m => ids.includes(m.groupId)).length;
    const line = (
      id: string,
      cap: number | undefined,
      held: number,
      ids: string[],
    ) => {
      const toImport = count(ids);
      return {
        id,
        cap: cap || null,
        held,
        toImport,
        over: cap ? Math.max(0, held + toImport - cap) : 0,
      };
    };
    const out = {
      groups: [] as AdoptionPreview['groups'],
      tiers: [] as AdoptionPreview['tiers'],
    };
    for (const tier of Object.values(o.config.tiers)) {
      const inTier = groups.filter(g => g.roleTier === tier.id);
      if (!inTier.length) continue;
      const state = await seatState(o.store, tier);
      const held = (id: string) =>
        state.activeSeats.filter(s => s.groupId === id).length;
      for (const g of inTier) {
        out.groups.push(line(g.id, g.seatCap, held(g.id), [g.id]));
      }
      out.tiers.push(
        line(
          tier.id,
          tier.globalSeatCap,
          state.activeSeats.length,
          inTier.map(g => g.id),
        ),
      );
    }
    return out;
  }

  async function preview(scope: AdoptionScope): Promise<AdoptionPreview> {
    const groups = await groupsIn(scope);
    const { seated, asked } = await taken(o.store);
    const members: Member[] = [];
    const leftOut: AdoptionLeftOut[] = [];
    const unreadGroups: string[] = [];
    let alreadySeated = 0;
    const people: Member[] = [];
    for (const group of groups) {
      let list;
      try {
        list = await o.groupsClient.listMembers(group.groupEmail);
      } catch (e) {
        o.logger.warn(
          `Adoption: members of a group of ${group.env} could not be read (${
            e instanceof Error ? e.name : 'unknown error'
          })`,
        );
        unreadGroups.push(group.id);
        continue;
      }
      for (const m of list) {
        const member = { groupId: group.id, email: normalizeEmail(m.email) };
        const out = (reason: AdoptionLeftOut['reason']) =>
          leftOut.push({ ...member, reason });
        if (seated.has(key(member))) alreadySeated += 1;
        else if (m.type === 'GROUP') out('nested_group');
        else if (
          m.type === 'SERVICE_ACCOUNT' ||
          member.email.endsWith('.gserviceaccount.com')
        ) {
          out('service_account');
        } else if (m.type !== 'USER') out('not_a_user');
        else if (
          !isAllowedUserEmail(
            member.email,
            o.config.governance.allowedUserEmailDomains,
          )
        ) {
          out('external_domain');
        } else if (asked.has(key(member))) out(asked.get(key(member))!);
        else people.push(member);
      }
    }
    const known = await directory(people.map(m => m.email));
    for (const member of people) {
      const activity = known.get(member.email);
      if (activity === 'active') members.push(member);
      else {
        leftOut.push({
          ...member,
          reason:
            activity === 'inactive'
              ? 'inactive_in_directory'
              : 'unknown_to_directory',
        });
      }
    }
    members.sort(byKey);
    const several = new Map<string, string[]>();
    for (const m of members) {
      several.set(m.email, [...(several.get(m.email) ?? []), m.groupId]);
    }
    return {
      digest: digestOf(members),
      members,
      leftOut: leftOut.sort(byKey),
      alreadySeated,
      unreadGroups,
      severalGroups: [...several]
        .filter(([, groupIds]) => groupIds.length > 1)
        .map(([email, groupIds]) => ({ email, groupIds })),
      ...(await figures(groups, members)),
    };
  }

  /** Under the locks of the requests: the groups first, then their tiers. */
  const locked = <T>(
    scope: AdoptionScope,
    work: (tx: LookerStore, groups: ManagedGroup[]) => Promise<T>,
  ) =>
    o.store.transaction(async tx => {
      const groups = await groupsIn(scope, tx);
      for (const g of groups) await tx.lockGroup(g.id);
      for (const tier of [...new Set(groups.map(g => g.roleTier))].sort()) {
        await tx.lockTier(tier);
      }
      return work(tx, groups);
    });

  async function confirm(
    actor: string,
    body: AdoptionScope & { digest: string; exclude?: string[] },
  ) {
    const read = await preview(body);
    const changed = { changed: true as const, preview: read };
    if (read.digest !== body.digest) return changed;
    const excluded = new Set((body.exclude ?? []).map(normalizeEmail));
    const wanted = read.members.filter(m => !excluded.has(m.email));
    const done = await locked(body, async (tx, groups) => {
      const { seated, asked } = await taken(tx);
      // Settled by somebody else since it was read: the list is shown again.
      if (wanted.some(m => seated.has(key(m)) || asked.has(key(m)))) {
        return false;
      }
      const at = now().toISOString();
      for (const m of wanted) {
        await tx.insertMembership({
          userEmail: m.email,
          groupId: m.groupId,
          effectiveTier: groups.find(g => g.id === m.groupId)!.roleTier,
          source: 'import',
          provisionedAt: at,
          status: 'active',
        });
        await tx.appendAudit({
          actor,
          action: 'looker.seat.import',
          target: m.email,
          dryRun: false,
          details: { groupId: m.groupId },
        });
      }
      return true;
    });
    if (!done) return { changed: true as const, preview: await preview(body) };
    const after = await preview(body);
    return {
      changed: false as const,
      imported: wanted.length,
      groups: after.groups,
      tiers: after.tiers,
    };
  }

  /** Forgets the imported seats; Google is not touched. One warned or being removed is left to that course. */
  async function undo(actor: string, scope: AdoptionScope) {
    return locked(scope, async (tx, groups) => {
      const ids = new Set(groups.map(g => g.id));
      const { asked } = await taken(tx);
      let removed = 0;
      const kept: Array<Member & { reason: 'warned' | 'request_open' }> = [];
      for (const seat of await tx.listSeats({})) {
        if (seat.source !== 'import' || !ids.has(seat.groupId)) continue;
        const member = { groupId: seat.groupId, email: seat.userEmail };
        if (seat.warn1SentAt || seat.warn2SentAt) {
          kept.push({ ...member, reason: 'warned' });
          continue;
        }
        if (asked.has(key(member))) {
          kept.push({ ...member, reason: 'request_open' });
          continue;
        }
        await tx.deleteMembership(seat.id);
        await tx.appendAudit({
          actor,
          action: 'looker.seat.import_undone',
          target: seat.userEmail,
          dryRun: false,
          details: { groupId: seat.groupId },
        });
        removed += 1;
      }
      return { removed, kept: kept.sort(byKey) };
    });
  }

  return { preview, confirm, undo };
}

export type Adoption = ReturnType<typeof createAdoption>;
