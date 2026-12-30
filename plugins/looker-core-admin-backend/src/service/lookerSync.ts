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
 * view and fields are configuration (`providers.lookerApi.activityQuery`, #32). Google documents the model
 * `system__activity`, the History explore with its "Query Run Count" and "Created Date" fields, and that History keeps
 * the past 90 days
 * (https://docs.cloud.google.com/looker/docs/usage-reports-with-system-activity-explores); the fields of an account's
 * e-mail, last login and last query are not documented. "30 days" is a filter expression
 * (https://docs.cloud.google.com/looker/docs/filter-expressions).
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
/** How long after the first reading the second one counts. Proposed. */
export const DEPARTURE_READING_GAP_MS = 3_600_000;
/** The time the retries of one run have to look again at Looker. */
const RETRY_BUDGET_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
/** Rows asked of System Activity; a full answer may be cut, so it counts as not read. */
export const ACTIVITY_ROW_LIMIT = 50_000;
/** Accounts asked of the directory at the same time: 5,000 people at 0.3 s each take under 3 minutes. */
const LOOKUPS_IN_PARALLEL = 10;

/** A read that did not answer within the time of its environment. */
class Cut extends Error {
  name = 'TimeBudgetExceeded';
}

/** The time one environment has: a read over it is left, and the environment is `cut`. */
function budgetUntil(deadline: number | undefined) {
  const budget = {
    cut: false,
    async within<T>(read: () => Promise<T>): Promise<T> {
      if (deadline === undefined) return read();
      const left = deadline - Date.now();
      let timer: NodeJS.Timeout | undefined;
      try {
        if (left <= 0) throw new Cut();
        return await Promise.race([
          read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Cut()), left);
          }),
        ]);
      } catch (e) {
        if (e instanceof Cut) budget.cut = true;
        throw e;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  return budget;
}
type Budget = ReturnType<typeof budgetUntil>;

export interface SyncDeps {
  store: LookerStore;
  service: AccessService;
  config: LookerCoreAdminConfig;
  groupsClient: Pick<CloudIdentityGroupsClient, 'listMembers'>;
  /** The Looker client of an environment, or why there is none. */
  lookerFor: (env: string) => LookerApiClient | 'not_configured' | 'simulated';
  activityOf: (email: string) => Promise<DirectoryActivity>;
  /** `gcpCore.shadowMode` refuses the writes. */
  writesRefused?: boolean;
  logger: LoggerService;
  now?: () => Date;
  /** Stop reading after this instant: what was not reached is left to the next run. */
  deadline?: number;
  /** Run before the retries: the inactivity warnings that must no longer stand are taken back. */
  beforeRetries?: () => Promise<unknown>;
}

/** Retries the approved requests and serves the waiting list: what "run now" did before the sync read anything. */
export async function retryAndPromote(
  service: AccessService,
  config: LookerCoreAdminConfig,
) {
  // The retries read Looker again before an inactivity removal: a time of their own.
  const retried = await service.retryApproved(
    ACTOR,
    Date.now() + RETRY_BUDGET_MS,
  );
  let promoted = 0;
  for (const tierId of Object.keys(config.tiers)) {
    promoted += (await service.promoteQueued(tierId, ACTOR)).length;
  }
  return { retried: retried.length, promoted };
}

export interface Activity {
  lastLoginAt?: string;
  lastQueryAt?: string;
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

/**
 * Users of the instance with their activity; `undefined` when a read failed. An answer that names nobody, while the
 * instance has users, is a failed read: it says nothing of anybody.
 */
async function readActivity(
  client: LookerApiClient,
  users: LookerUser[] | undefined,
  config: LookerCoreAdminConfig,
  logger: LoggerService,
  budget: Budget,
): Promise<
  | {
      byEmail: Map<string, Activity | null>;
      /** Queries of the last 30 days; `undefined`: not read. */
      counts?: Map<string, number | null>;
    }
  | undefined
> {
  if (!users) return undefined;
  const { view, fields } = config.activityQuery;
  const ask = async (
    asked: string[],
    filters?: Record<string, string>,
  ): Promise<Array<[string, Record<string, unknown>]> | undefined> => {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = await budget.within(() =>
        client.runSystemActivityQuery({
          view,
          fields: asked,
          ...(filters ? { filters } : {}),
          limit: ACTIVITY_ROW_LIMIT,
        }),
      );
    } catch (e) {
      logger.warn(`System Activity could not be read (${errorName(e)})`);
      return undefined;
    }
    if (rows.length >= ACTIVITY_ROW_LIMIT) {
      logger.warn('System Activity answered its row limit: not used');
      return undefined;
    }
    const named = rows.flatMap(row => {
      const email = row[fields.email];
      return typeof email === 'string'
        ? [[normalizeEmail(email), row] as [string, Record<string, unknown>]]
        : [];
    });
    if (!named.length && users.length) {
      logger.warn('System Activity answered for nobody: not used');
      return undefined;
    }
    return named;
  };

  const rows = await ask([
    fields.email,
    fields.lastLoginAt,
    fields.lastQueryAt,
  ]);
  if (!rows) return undefined;
  const byEmail = new Map<string, Activity | null>();
  for (const user of users) {
    if (user.email) byEmail.set(user.email, { lastLoginAt: user.lastLoginAt });
  }
  for (const [key, row] of rows) {
    const known = byEmail.get(key);
    if (known === null) continue;
    const login = timestamp(row[fields.lastLoginAt]);
    const query = timestamp(row[fields.lastQueryAt]);
    if (login === null || query === null) {
      // Not readable: this account's activity is not known, rather than absent.
      byEmail.set(key, null);
      continue;
    }
    byEmail.set(key, {
      lastLoginAt: latest(known?.lastLoginAt, login),
      lastQueryAt: latest(known?.lastQueryAt, query),
    });
  }
  // Asked apart, with its own filter: the history holds 90 days, and the other dates must not be cut to 30.
  const counted = await ask([fields.email, fields.queries30d], {
    [fields.queryDate]: '30 days',
  });
  const counts =
    counted &&
    new Map(
      counted.flatMap(([email, row]) => {
        const n = row[fields.queries30d];
        // Anything but a number: not read for this account, never zero.
        return [[email, typeof n === 'number' ? n : null] as const];
      }),
    );
  return { byEmail, counts };
}

/**
 * What Looker says of each account now, for who is about to act on it: `undefined` when it cannot be read, `null` for
 * an account whose row could not be understood. An account it does not name is absent.
 */
export async function freshActivity(
  client: LookerApiClient,
  config: LookerCoreAdminConfig,
  logger: LoggerService,
  deadline?: number,
): Promise<Map<string, Activity | null> | undefined> {
  const budget = budgetUntil(deadline);
  let users: LookerUser[];
  try {
    users = await budget.within(() => client.listUsers());
  } catch (e) {
    logger.warn(`Looker users could not be read (${errorName(e)})`);
    return undefined;
  }
  return (await readActivity(client, users, config, logger, budget))?.byEmail;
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
  /** A read did not answer within the time of the environment. */
  cut: boolean;
  /** Direct IAM bindings are not read by this version. */
  iam: Read;
  seats: {
    total: number;
    activityRead: number;
    activityNotRead: number;
    departed: number;
    /** Accounts read as inactive for the first time: nothing is removed on one reading. */
    awaitingSecondReading: number;
    unconfirmed: number;
    /** Holders the directory was not asked about, for lack of time. */
    notLookedUp: number;
  };
  findings: { opened: number; resolved: number };
}

/** The directory status of each account, several at a time; an account not reached has no entry. */
async function lookUp(
  emails: string[],
  o: SyncDeps,
  budget: Budget,
  known: Map<string, DirectoryActivity>,
): Promise<void> {
  const queue = emails.filter(e => !known.has(e));
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const email = queue[next++];
      try {
        known.set(email, await budget.within(() => o.activityOf(email)));
      } catch (e) {
        if (e instanceof Cut) return;
        o.logger.warn(`Directory lookup failed (${errorName(e)})`);
        known.set(email, 'unknown');
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(LOOKUPS_IN_PARALLEL, queue.length) }, worker),
  );
}

async function syncEnvironment(
  env: string,
  groups: ManagedGroup[],
  o: SyncDeps,
  budget: Budget,
  directory: Map<string, DirectoryActivity>,
  departed: StoredMembership[],
): Promise<EnvironmentSummary> {
  const now = (o.now ?? (() => new Date()))();
  const at = now.toISOString();
  const members = new Map<string, string[]>();
  for (const group of groups) {
    try {
      const list = await budget.within(() =>
        o.groupsClient.listMembers(group.groupEmail),
      );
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
      users = await budget.within(() => client.listUsers());
    } catch (e) {
      o.logger.warn(
        `Looker users of ${env} could not be read (${errorName(e)})`,
      );
    }
  }
  const tiers =
    typeof client !== 'string' && users
      ? await budget
          .within(() => readTiers(client, users!, o.config, o.logger))
          .catch(() => undefined)
      : undefined;
  const activity =
    typeof client !== 'string'
      ? await readActivity(client, users, o.config, o.logger, budget)
      : undefined;

  const groupIds = new Set(groups.map(g => g.id));
  const seats = (await o.store.listSeats({})).filter(s =>
    groupIds.has(s.groupId),
  );
  const userByEmail = new Map((users ?? []).map(u => [u.email, u]));
  let activityRead = 0;
  for (const seat of seats) {
    const seen = activity?.byEmail.get(seat.userEmail);
    // `null`: this account's row could not be understood. No entry at all: it never signed in.
    if (!activity || seen === null) continue;
    // A date that is known stays: an answer that no longer holds it (Looker keeps 90 days) does not erase it.
    const lastLoginAt = latest(seat.lastLoginAt, seen?.lastLoginAt);
    const lastQueryAt = latest(seat.lastQueryAt, seen?.lastQueryAt);
    const last = latest(seat.provisionedAt, lastLoginAt, lastQueryAt)!;
    const user = userByEmail.get(seat.userEmail);
    await o.store.updateMembership(seat.id, {
      lastLoginAt: lastLoginAt ?? null,
      lastQueryAt: lastQueryAt ?? null,
      // No row: no query. A row that could not be understood: not read.
      queries30d:
        activity.counts && activity.counts.get(seat.userEmail) !== null
          ? activity.counts.get(seat.userEmail) ?? 0
          : null,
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
  await lookUp(holders, o, budget, directory);
  const inactive = new Set(
    holders.filter(e => directory.get(e) === 'inactive'),
  );
  const unknown = new Set(holders.filter(e => directory.get(e) === 'unknown'));
  const notLookedUp = new Set(holders.filter(e => !directory.has(e)));
  // A departure counts at the second reading in a row, at another run: one wrong answer removes nobody.
  const open = await o.store.listOpenFindings(env);
  const readings = open.filter(
    f => f.type === 'departed_user' && f.details.inactive === true,
  );
  // A reading recorded without its date is dated from the run that made it.
  const sinceOf = (f: (typeof readings)[number]) =>
    String(f.details.since ?? f.lastSeenAt);
  // Already read so, and long enough ago: two runs in the same minute are one reading.
  const readBefore = new Set(
    readings
      .filter(
        f => now.getTime() - Date.parse(sinceOf(f)) >= DEPARTURE_READING_GAP_MS,
      )
      .map(f => f.subjectEmail),
  );
  const marked = new Set(readings.map(f => f.subjectEmail));
  const first = [...inactive].filter(e => !readBefore.has(e)).length;
  departed.push(
    ...seats.filter(
      s => inactive.has(s.userEmail) && readBefore.has(s.userEmail),
    ),
  );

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
    const seated = new Set(
      seats.filter(s => s.groupId === group.id).map(s => s.userEmail),
    );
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
        seated: reserved.has(email) || seated.has(email),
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
  // An account the directory could not confirm keeps the departure already seen; one it was not asked about keeps
  // whatever was said of it.
  drift.push(
    ...open
      .filter(
        f =>
          (f.type === 'departed_user' && unknown.has(f.subjectEmail)) ||
          ((f.type === 'departed_user' || f.type === 'unconfirmed_account') &&
            notLookedUp.has(f.subjectEmail)),
      )
      .map(f => account(f.type as DriftFindingType, f.subjectEmail)),
  );
  const plan = reconcileFindings(
    open.filter(f => computed.has(f.type)),
    drift,
    env,
    now.getTime(),
  );
  await o.store.applyFindingsPlan(env, plan, at);
  // What this run read: `unknown` breaks the row, an account not asked about leaves it as it was.
  await o.store.markDepartureReadings(
    env,
    [...inactive].filter(e => !marked.has(e)),
    { inactive: true, since: at },
  );
  await o.store.markDepartureReadings(env, [...unknown], { inactive: false });
  for (const f of readings) {
    if (!f.details.since && inactive.has(f.subjectEmail)) {
      await o.store.markDepartureReadings(env, [f.subjectEmail], {
        inactive: true,
        since: sinceOf(f),
      });
    }
  }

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
    cut: budget.cut,
    iam: 'not_read',
    seats: {
      total: seats.length,
      activityRead,
      activityNotRead: seats.length - activityRead,
      departed: inactive.size,
      awaitingSecondReading: first,
      unconfirmed: unknown.size,
      notLookedUp: notLookedUp.size,
    },
    findings: {
      opened: plan.toOpen.length,
      resolved: plan.toResolve.length,
    },
  };
}

interface Departures {
  env: string;
  /** Seats of the environment. */
  seats: number;
  departed: StoredMembership[];
}

/**
 * How many departures a day always passes, however few the seats: a team of twelve loses two people. Proposed.
 */
export const DEPARTURE_FLOOR = 3;
/** A group of an environment where nothing is written: the plugin's, gcp-core's or the environment's shadow mode. */
const writesNothing = (
  o: { config: LookerCoreAdminConfig; writesRefused?: boolean },
  env: string | undefined,
) =>
  o.config.shadowMode ||
  !!o.writesRefused ||
  (o.config.environments.find(e => e.id === env)?.shadowMode ?? true);

/**
 * Whether a removal filed for a departure may still be written (`AccessService` asks before every write): the setting
 * is on, the environment writes, the directory says inactive now, and two readings said so. One filed while in shadow
 * mode is never written.
 */
export function createDepartureCheck(o: {
  store: LookerStore;
  config: LookerCoreAdminConfig;
  activityOf: (email: string) => Promise<DirectoryActivity>;
  writesRefused?: boolean;
  now?: () => Date;
}) {
  return async (removal: {
    groupId: string;
    targetEmail: string;
    createdAt: string;
  }): Promise<'stands' | 'unknown' | 'not'> => {
    const env = (await o.store.getGroup(removal.groupId))?.env;
    if (!o.config.sync.offboardDeparted || writesNothing(o, env)) return 'not';
    // An earlier version filed it while nothing was written: it was never meant to be.
    if (
      await o.store.wasHeldByShadow(
        removal.targetEmail,
        removal.groupId,
        removal.createdAt,
      )
    ) {
      return 'not';
    }
    const activity = await o
      .activityOf(removal.targetEmail)
      .catch(() => 'unknown' as const);
    if (activity === 'unknown') return 'unknown';
    if (activity !== 'inactive') return 'not';
    const now = (o.now?.() ?? new Date()).getTime();
    const read = (await o.store.listOpenFindings(env)).some(
      f =>
        f.type === 'departed_user' &&
        f.subjectEmail === removal.targetEmail &&
        f.details.inactive === true &&
        now - Date.parse(String(f.details.since ?? f.lastSeenAt)) >=
          DEPARTURE_READING_GAP_MS,
    );
    return read ? 'stands' : 'not';
  };
}

/** Over this share of the holders unconfirmed by the directory, nobody is removed. Proposed. */
export const DIRECTORY_DOUBT_SHARE = 0.2;

/** The departures filed in the last day, by environment. */
async function filedToday(o: SyncDeps) {
  const since = (o.now?.() ?? new Date()).getTime() - DAY_MS;
  const groups = new Map(
    (await o.store.listGroups({})).map(g => [g.id, g.env]),
  );
  const filed: string[] = [];
  for (const r of await o.store.listRequests({
    statuses: ['approved', 'revoked', 'failed'],
  })) {
    if (
      r.requestType === 'revoke' &&
      r.requesterEmail === ACTOR &&
      Date.parse(r.createdAt) >= since &&
      ((await o.store.removalCause(r.id)) ?? 'departure') === 'departure'
    ) {
      filed.push(groups.get(r.groupId) ?? '');
    }
  }
  return filed;
}

/**
 * Removes the seats of departed users, unless the run was cut, a large part of the directory did not answer, or the
 * departures of a day would pass the ceiling in one environment or in all: then nothing is removed, and the run fails
 * and says so, so that a bad directory never empties the groups.
 */
async function offboard(
  o: SyncDeps,
  environments: Departures[],
  cut: boolean,
  directory: Map<string, DirectoryActivity>,
) {
  if (cut) return { removals: 0, skipped: 'run_cut' as const };
  const doubted = [...directory.values()].filter(a => a === 'unknown').length;
  if (doubted > 1 && doubted > directory.size * DIRECTORY_DOUBT_SHARE) {
    o.logger.error(
      `${SYNC_JOB}: nothing removed, the directory did not confirm ${doubted} of ${directory.size} accounts`,
    );
    return { removals: 0, skipped: 'directory_in_error' as const };
  }
  const share = o.config.sync.maxRemovalShare;
  const ceilingOf = (seats: number) =>
    Math.max(DEPARTURE_FLOOR, Math.floor(seats * share));
  const departed = environments.flatMap(e => e.departed);
  if (!departed.length) return { removals: 0 };
  // The ceiling is of a day: what was filed in the last one counts, against the seats there were then.
  const today = await filedToday(o);
  const overCeiling: Array<{
    env: string | undefined;
    departures: number;
    ceiling: number;
  }> = [];
  for (const e of environments) {
    const done = today.filter(env => env === e.env).length;
    const departures = e.departed.length + done;
    const ceiling = ceilingOf(e.seats + done);
    if (e.departed.length && departures > ceiling) {
      overCeiling.push({ env: e.env, departures, ceiling });
    }
  }
  const inAll = ceilingOf((await o.store.listSeats({})).length + today.length);
  if (departed.length + today.length > inAll) {
    overCeiling.push({
      env: undefined,
      departures: departed.length + today.length,
      ceiling: inAll,
    });
  }
  if (overCeiling.length) {
    o.logger.error(
      `${SYNC_JOB}: removal ceiling, nothing removed: ${overCeiling
        .map(
          c =>
            `${c.departures} departures over ${c.ceiling} ${
              c.env ? `in ${c.env}` : 'in all'
            }`,
        )
        .join(', ')}`,
    );
    return { removals: 0, overCeiling };
  }
  // Where nothing is written, nothing is filed either: a request waiting would be written later.
  const envOf = new Map((await o.store.listGroups({})).map(g => [g.id, g.env]));
  const filed = departed.filter(s => !writesNothing(o, envOf.get(s.groupId)));
  const held = departed.length - filed.length;
  let removals = 0;
  for (const seat of filed) {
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
  return { removals, ...(held ? { wouldRemove: held } : {}) };
}

/** When each environment was last reached by a run: the one waiting longest goes first. */
async function lastReached(store: LookerStore) {
  const reached = new Map<string, string>();
  for (const run of await store.listJobRuns(50, SYNC_JOB)) {
    const environments = run.summary?.environments as
      | Array<{ env: string }>
      | undefined;
    for (const { env } of environments ?? []) {
      if (!reached.has(env)) reached.set(env, run.startedAt);
    }
  }
  return reached;
}

/** One run of the job over every environment. */
export async function runLookerSync(o: SyncDeps): Promise<JobResult> {
  await o.beforeRetries?.().catch(e => {
    o.logger.warn(`Warnings not taken back (${errorName(e)})`);
  });
  const waiting = await retryAndPromote(o.service, o.config);
  const groups = await o.store.listGroups({ activeOnly: true });
  const reached = await lastReached(o.store);
  const environments = o.config.environments
    .map(e => e.id)
    .sort((a, b) => (reached.get(a) ?? '').localeCompare(reached.get(b) ?? ''));
  const summaries: EnvironmentSummary[] = [];
  const notReached: string[] = [];
  const departures: Departures[] = [];
  const directory = new Map<string, DirectoryActivity>();
  for (const [index, env] of environments.entries()) {
    const now = Date.now();
    if (o.deadline !== undefined && now >= o.deadline) {
      notReached.push(env);
      continue;
    }
    // The time left is shared between the environments left: none takes that of the next ones.
    const budget = budgetUntil(
      o.deadline === undefined
        ? undefined
        : now + (o.deadline - now) / (environments.length - index),
    );
    const departed: StoredMembership[] = [];
    const summary = await syncEnvironment(
      env,
      groups.filter(g => g.env === env),
      o,
      budget,
      directory,
      departed,
    );
    summaries.push(summary);
    departures.push({ env, seats: summary.seats.total, departed });
  }
  const cut = notReached.length > 0 || summaries.some(s => s.cut);
  const offboarding = o.config.sync.offboardDeparted
    ? await offboard(o, departures, cut, directory)
    : { removals: 0 };
  const { removals, ...why } = offboarding;
  return {
    summary: {
      ...waiting,
      environments: summaries,
      notReached,
      departed: departures.reduce((n, e) => n + e.departed.length, 0),
      offboarding: {
        enabled: o.config.sync.offboardDeparted,
        removalsFiled: removals,
        ...why,
      },
    },
    ...('overCeiling' in why ? { error: 'removal_ceiling' } : {}),
    ...('skipped' in why && why.skipped === 'directory_in_error'
      ? { error: 'directory_in_error' }
      : {}),
  };
}

function errorName(e: unknown): string {
  return e instanceof Error ? e.name : 'unknown error';
}
