/**
 * The `looker-sync` job (spec §4.3.1): retries what waits, then reads Cloud Identity, Looker and the directory and
 * records what it read. It reads only, apart from two writes to Cloud Identity, both through the shadow boundary:
 * the retry of requests people approved, and, when `sync.offboardDeparted` is on, the removal of departed users.
 *
 * What could not be read is recorded as not read: it never becomes "no activity", "no member" or "departed", and it
 * never resolves a finding.
 *
 * Looker sources: users and `logged_in_at`
 * (https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/User/all_users), roles and their
 * permission sets (.../methods/Role/all_roles, .../Role/role_groups), System Activity through
 * `run_inline_query` with `query_timezone` (.../methods/Query/run_inline_query). The names of the System Activity
 * view and fields are not documented: they are configuration (`providers.lookerApi.activityQuery`, #32).
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { CloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  detectDrift,
  effectiveLicenceTier,
  normalizeEmail,
  reconcileFindings,
  type DriftFinding,
  type DriftFindingType,
  type LookerCoreAdminConfig,
  type ManagedGroup,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { LookerStore, StoredMembership } from '../database/LookerStore';
import type { LookerApiClient, LookerUser } from '../looker/types';
import { AccessError, type AccessService } from './AccessService';
import type { DirectoryActivity } from './AccessService';
import type { JobResult } from './jobs';

export const SYNC_JOB = 'looker-sync';
const ACTOR = `system:${SYNC_JOB}`;
const DAY_MS = 86_400_000;
/** Rows asked of System Activity; a full answer may be cut, so it counts as not read. */
export const ACTIVITY_ROW_LIMIT = 50_000;

export interface SyncDeps {
  store: LookerStore;
  service: AccessService;
  config: LookerCoreAdminConfig;
  groupsClient: Pick<CloudIdentityGroupsClient, 'listMembers'>;
  /** The Looker client of an environment, or why there is none. */
  lookerFor: (env: string) => LookerApiClient | 'not_configured' | 'simulated';
  activityOf: (email: string) => Promise<DirectoryActivity>;
  logger: LoggerService;
  now?: () => Date;
  /** Stop reading after this instant: what was not reached is left to the next run. */
  deadline?: number;
}

/** Retries the approved requests and serves the waiting list: what "run now" did before the sync read anything. */
export async function retryAndPromote(
  service: AccessService,
  config: LookerCoreAdminConfig,
) {
  const retried = await service.retryApproved(ACTOR);
  let promoted = 0;
  for (const tierId of Object.keys(config.tiers)) {
    promoted += (await service.promoteQueued(tierId, ACTOR)).length;
  }
  return { retried: retried.length, promoted };
}

interface Activity {
  lastLoginAt?: string;
  lastQueryAt?: string;
  queries30d?: number;
}

/** A timestamp of System Activity, asked in UTC; `null`: there, but not readable. */
function timestamp(value: unknown): string | undefined | null {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(' ', 'T');
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text}Z`;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}Z$/.test(zoned) ? value : zoned);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const latest = (...values: Array<string | undefined>) =>
  values
    .filter((v): v is string => !!v)
    .sort()
    .pop();

/** Users of the instance with their activity; `undefined` when one of the two reads failed. */
async function readActivity(
  client: LookerApiClient,
  users: LookerUser[] | undefined,
  config: LookerCoreAdminConfig,
  logger: LoggerService,
): Promise<Map<string, Activity | null> | undefined> {
  if (!users) return undefined;
  const { view, fields } = config.activityQuery;
  let rows: Array<Record<string, unknown>>;
  try {
    rows = await client.runSystemActivityQuery({
      view,
      fields: [
        fields.email,
        fields.lastLoginAt,
        fields.lastQueryAt,
        fields.queries30d,
      ],
      limit: ACTIVITY_ROW_LIMIT,
    });
  } catch (e) {
    logger.warn(`System Activity could not be read (${errorName(e)})`);
    return undefined;
  }
  if (rows.length >= ACTIVITY_ROW_LIMIT) {
    logger.warn('System Activity answered its row limit: not used');
    return undefined;
  }
  const byEmail = new Map<string, Activity | null>();
  for (const user of users) {
    if (user.email) byEmail.set(user.email, { lastLoginAt: user.lastLoginAt });
  }
  for (const row of rows) {
    const email = row[fields.email];
    if (typeof email !== 'string') continue;
    const key = normalizeEmail(email);
    const known = byEmail.get(key);
    if (known === null) continue;
    const login = timestamp(row[fields.lastLoginAt]);
    const query = timestamp(row[fields.lastQueryAt]);
    const count = row[fields.queries30d];
    if (login === null || query === null) {
      // Not readable: this account's activity is not known, rather than absent.
      byEmail.set(key, null);
      continue;
    }
    byEmail.set(key, {
      lastLoginAt: latest(known?.lastLoginAt, login),
      lastQueryAt: latest(known?.lastQueryAt, query),
      queries30d: typeof count === 'number' ? count : undefined,
    });
  }
  return byEmail;
}

/** Effective licence tier of each user, or `undefined` when the roles could not be read. */
async function readTiers(
  client: LookerApiClient,
  users: LookerUser[],
  config: LookerCoreAdminConfig,
  logger: LoggerService,
) {
  try {
    const roles = await client.listRoles();
    const groupRoleIds: Record<string, string[]> = {};
    for (const role of roles) {
      for (const groupId of await client.listRoleGroupIds(role.id)) {
        (groupRoleIds[groupId] ??= []).push(role.id);
      }
    }
    const byId = Object.fromEntries(
      roles.map(r => [
        r.id,
        { name: r.name, permissions: r.permissions, isAdmin: r.allAccess },
      ]),
    );
    return new Map(
      users.map(u => [
        u.id,
        effectiveLicenceTier(u, byId, groupRoleIds, config.roleTierFallback),
      ]),
    );
  } catch (e) {
    logger.warn(`Looker roles could not be read (${errorName(e)})`);
    return undefined;
  }
}

type Read = 'read' | 'not_read' | 'not_configured' | 'simulated';

export interface EnvironmentSummary {
  env: string;
  groups: { read: number; notRead: number };
  users: Read;
  roles: Read;
  activity: Read;
  /** Direct IAM bindings are not read by this version. */
  iam: Read;
  seats: {
    total: number;
    activityRead: number;
    activityNotRead: number;
    departed: number;
    unconfirmed: number;
  };
  findings: { opened: number; resolved: number };
}

async function syncEnvironment(
  env: string,
  groups: ManagedGroup[],
  o: SyncDeps,
  departed: StoredMembership[],
): Promise<EnvironmentSummary> {
  const now = (o.now ?? (() => new Date()))();
  const at = now.toISOString();
  const members = new Map<string, string[]>();
  for (const group of groups) {
    try {
      const list = await o.groupsClient.listMembers(group.groupEmail);
      members.set(
        group.id,
        list.filter(m => m.type === 'USER').map(m => normalizeEmail(m.email)),
      );
    } catch (e) {
      o.logger.warn(
        `Members of group ${group.env}/${group.domain}/${
          group.roleTier
        } could not be read (${errorName(e)})`,
      );
    }
  }
  const allGroups = members.size === groups.length;

  const client = o.lookerFor(env);
  const absent = typeof client === 'string' ? client : undefined;
  let users: LookerUser[] | undefined;
  if (typeof client !== 'string') {
    try {
      users = await client.listUsers();
    } catch (e) {
      o.logger.warn(
        `Looker users of ${env} could not be read (${errorName(e)})`,
      );
    }
  }
  const tiers =
    typeof client !== 'string' && users
      ? await readTiers(client, users, o.config, o.logger)
      : undefined;
  const activity =
    typeof client !== 'string'
      ? await readActivity(client, users, o.config, o.logger)
      : undefined;

  const groupIds = new Set(groups.map(g => g.id));
  const seats = (await o.store.listSeats({})).filter(s =>
    groupIds.has(s.groupId),
  );
  const userByEmail = new Map((users ?? []).map(u => [u.email, u]));
  let activityRead = 0;
  for (const seat of seats) {
    const seen = activity?.get(seat.userEmail);
    // `null`: this account's row could not be understood. No entry at all: it never signed in.
    if (!activity || seen === null) continue;
    const last = latest(
      seat.provisionedAt,
      seen?.lastLoginAt,
      seen?.lastQueryAt,
    )!;
    const user = userByEmail.get(seat.userEmail);
    await o.store.updateMembership(seat.id, {
      lastLoginAt: seen?.lastLoginAt ?? null,
      lastQueryAt: seen?.lastQueryAt ?? null,
      queries30d: seen?.queries30d,
      idleDays: Math.max(
        0,
        Math.floor((now.getTime() - Date.parse(last)) / DAY_MS),
      ),
      activityReadAt: at,
      lookerUserId: user?.id,
      effectiveTier: user ? tiers?.get(user.id) : undefined,
    });
    activityRead += 1;
  }

  const holders = [...new Set(seats.map(s => s.userEmail))];
  const inactive = new Set<string>();
  const unknown = new Set<string>();
  for (const email of holders) {
    let state: DirectoryActivity;
    try {
      state = await o.activityOf(email);
    } catch (e) {
      o.logger.warn(`Directory lookup failed (${errorName(e)})`);
      state = 'unknown';
    }
    if (state === 'inactive') inactive.add(email);
    if (state === 'unknown') unknown.add(email);
  }
  departed.push(...seats.filter(s => inactive.has(s.userEmail)));

  // Findings: only what the sources read in full can say.
  const computed = new Set<DriftFindingType>([
    'departed_user',
    'unconfirmed_account',
  ]);
  const snapshotGroups = [];
  for (const group of groups) {
    const list = members.get(group.id);
    if (!list) continue;
    const firstSeen = await o.store.recordSightings(group.id, list, at);
    const reserved = new Set(
      (
        await o.store.listRequests({
          statuses: ['approved'],
          groupIds: [group.id],
        })
      )
        .filter(r => r.requestType !== 'revoke')
        .map(r => r.targetEmail),
    );
    snapshotGroups.push({
      id: group.id,
      licenceTier: o.config.tiers[group.roleTier]?.licenceTier ?? 'viewer',
      members: list.map(email => ({
        email,
        since: firstSeen.get(email),
        seated:
          reserved.has(email) ||
          seats.some(s => s.groupId === group.id && s.userEmail === email),
      })),
    });
  }
  if (allGroups) computed.add('unseated_group_member');
  if (allGroups && users) computed.add('orphaned_group_member');
  if (allGroups && users && tiers) {
    computed.add('unmanaged_looker_user').add('tier_mismatch');
  }
  const revoked = await o.store.listRequests({
    statuses: ['revoked'],
    groupIds: [...groupIds],
  });
  const drift = detectDrift(
    {
      env,
      graceDays: o.config.sync.orphanGraceDays,
      excludedEmails: [],
      groups: snapshotGroups,
      lookerUsers: (users ?? [])
        .filter((u): u is LookerUser & { email: string } => !!u.email)
        .map(u => ({
          email: u.email,
          effectiveTier: tiers?.get(u.id) ?? 'none',
          isDisabled: u.isDisabled,
          isServiceAccount: u.isServiceAccount,
          lastLoginAt: u.lastLoginAt,
        })),
      recentRemovals: revoked.map(r => ({
        email: r.targetEmail,
        removedAt: r.decidedAt ?? r.createdAt,
      })),
    },
    now.getTime(),
  ).findings.filter(f => computed.has(f.type));
  const account = (type: DriftFindingType, email: string): DriftFinding => ({
    env,
    type,
    subjectEmail: email,
    details: {},
  });
  drift.push(
    ...[...inactive].map(e => account('departed_user', e)),
    ...[...unknown].map(e => account('unconfirmed_account', e)),
  );
  const open = await o.store.listOpenFindings(env);
  // An account the directory could not confirm keeps the departure already seen.
  drift.push(
    ...open
      .filter(f => f.type === 'departed_user' && unknown.has(f.subjectEmail))
      .map(f => account('departed_user', f.subjectEmail)),
  );
  const plan = reconcileFindings(
    open.filter(f => computed.has(f.type)),
    drift,
    env,
    now.getTime(),
  );
  await o.store.applyFindingsPlan(env, plan, at);

  const read = (ok: boolean): Read => {
    if (absent) return absent;
    return ok ? 'read' : 'not_read';
  };
  return {
    env,
    groups: { read: members.size, notRead: groups.length - members.size },
    users: read(!!users),
    roles: read(!!tiers),
    activity: read(!!activity),
    iam: 'not_read',
    seats: {
      total: seats.length,
      activityRead,
      activityNotRead: seats.length - activityRead,
      departed: inactive.size,
      unconfirmed: unknown.size,
    },
    findings: {
      opened: plan.toOpen.length,
      resolved: plan.toResolve.length,
    },
  };
}

/**
 * Removes the seats of departed users, unless that would be more than the ceiling: then nothing is removed and the
 * run fails, so that one bad read of the directory never empties the groups.
 */
async function offboard(o: SyncDeps, departed: StoredMembership[]) {
  const total = (await o.store.listSeats({})).length;
  const ceiling = Math.max(
    1,
    Math.floor(total * o.config.sync.maxRemovalShare),
  );
  if (departed.length > ceiling) {
    return { removals: 0, ceiling, over: true };
  }
  let removals = 0;
  for (const seat of departed) {
    try {
      await o.service.createRequest(
        ACTOR,
        {
          requestType: 'revoke',
          groupId: seat.groupId,
          targetEmail: seat.userEmail,
          justification: 'The directory reports this account as inactive',
        },
        { isAdmin: true },
      );
      removals += 1;
    } catch (e) {
      // A removal already filed, or a seat given up meanwhile, is not an error.
      if (!(e instanceof AccessError)) throw e;
    }
  }
  return { removals, ceiling, over: false };
}

/** One run of the job over every environment. */
export async function runLookerSync(o: SyncDeps): Promise<JobResult> {
  const waiting = await retryAndPromote(o.service, o.config);
  const groups = await o.store.listGroups({ activeOnly: true });
  const seats = await o.store.listSeats({});
  // The environment read longest ago first, so that a run cut by its time budget resumes where it stopped.
  const staleness = (env: string) => {
    const ids = new Set(groups.filter(g => g.env === env).map(g => g.id));
    const reads = seats
      .filter(s => ids.has(s.groupId))
      .map(s => s.activityReadAt ?? '');
    return reads.sort()[0] ?? '';
  };
  const environments = o.config.environments
    .map(e => e.id)
    .sort((a, b) => staleness(a).localeCompare(staleness(b)));
  const summaries: EnvironmentSummary[] = [];
  const notReached: string[] = [];
  const departed: StoredMembership[] = [];
  for (const env of environments) {
    if (o.deadline !== undefined && Date.now() > o.deadline) {
      notReached.push(env);
      continue;
    }
    summaries.push(
      await syncEnvironment(
        env,
        groups.filter(g => g.env === env),
        o,
        departed,
      ),
    );
  }
  const offboarding = o.config.sync.offboardDeparted
    ? await offboard(o, departed)
    : { removals: 0, ceiling: 0, over: false };
  return {
    summary: {
      ...waiting,
      environments: summaries,
      notReached,
      departed: departed.length,
      offboarding: {
        enabled: o.config.sync.offboardDeparted,
        removalsFiled: offboarding.removals,
        ...(offboarding.over ? { ceiling: offboarding.ceiling } : {}),
      },
    },
    ...(offboarding.over ? { error: 'removal_ceiling' } : {}),
  };
}

function errorName(e: unknown): string {
  return e instanceof Error ? e.name : 'unknown error';
}
