/**
 * The `looker-activity` job (spec §4.3.2): warns seats nobody uses, then removes them, by each tier's
 * `inactivityPolicy`. Somebody loses an access here, so it does nothing on a doubt:
 *
 * - off unless `lookerCoreAdmin.inactivity.enabled`;
 * - only on an activity read recently (`sync.maxReadAgeDays`), and, right before a removal, read again from Looker:
 *   not readable then, no removal;
 * - only for who waits: the seat of somebody idle is warned and taken back while a cap holds a queued request back,
 *   one seat for each request it lets in, who is warned already first, then the longest idle; none while the caps are
 *   below the seats held; the need is looked at again before each removal; when nobody waits any more the warnings are
 *   taken back and told (`demand.ts`);
 * - a seat that cannot be taken (no address, account not confirmed, activity not read for days) does not keep the turn;
 * - never somebody listed in `inactivity.exceptions`; a seat never used counts from the day it was given (unless
 *   `reclaimNeverSignedIn` is off);
 * - a warning is recorded only once delivered, with what it promised: never a removal before the date told, never one
 *   about another idleness, a warning left too long expires, a shorter setting applies to new warnings only;
 * - using Looker again cancels the warnings;
 * - an account the directory does not confirm as active, or that Looker no longer names, is left alone (departures are
 *   the sync's work): warned once, then reported at each run, not warned again every month;
 * - a run that could not read Looker before a removal is recorded as failed;
 * - a run removes at most `inactivity.maxReclaimShare` of the seats, the longest idle first; who waits is told the new
 *   date and the run is marked failed, so that somebody looks;
 * - a seat changed while the job runs is left as it is;
 * - in shadow mode nothing is sent, recorded nor removed: the run says what it would do.
 *
 * A removal is a request like another, through the shadow boundary, and frees the seat for the waiting list.
 * Looker's System Activity is cached up to 12 hours (https://docs.cloud.google.com/looker/docs/elite-system-activity):
 * the warnings say so.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { NotificationProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  activityState,
  evaluateInactivity,
  type InactivityPolicy,
  type LookerCoreAdminConfig,
  type ManagedGroup,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type {
  LookerStore,
  StoredMembership,
  WarningPromise,
} from '../database/LookerStore';
import { AccessError, type AccessService, type SeatUse } from './AccessService';
import {
  WARNING_FINAL_TEAM,
  WARNING_WITHDRAWN,
  WARNING_WITHDRAWN_TEAM,
} from './notices';
import type { DirectoryActivity } from './AccessService';
import { selectForDemand } from './demand';
import type { JobResult } from './jobs';
import { freshActivity, type SyncDeps } from './lookerSync';

export const ACTIVITY_JOB = 'looker-activity';
const ACTOR = `system:${ACTIVITY_JOB}`;
const DAY_MS = 86_400_000;

export interface ActivityDeps {
  store: LookerStore;
  service: AccessService;
  config: LookerCoreAdminConfig;
  activityOf: (email: string) => Promise<DirectoryActivity>;
  /** The Looker of an environment, to read again before removing. */
  lookerFor: SyncDeps['lookerFor'];
  audit: Pick<AuditLog, 'append'>;
  notifications: NotificationProvider;
  /** `gcpCore.shadowMode` refuses the writes. */
  writesRefused?: boolean;
  /** HTTPS link to the plugin page. */
  link?: string;
  logger: LoggerService;
  now?: () => Date;
  /** Past this time the run stops; the next one goes on. */
  deadline?: number;
}

type Warning = 'warn1' | 'warn2';

interface Candidate {
  seat: StoredMembership;
  group: ManagedGroup;
  policy: InactivityPolicy;
  /** The last activity, or the day the seat was given. */
  last: number;
}

/** How many of those a shadow run would warn are named in its summary. */
const WOULD_LISTED = 200;
/** A warned seat not read for longer than this no longer keeps the turn. Proposed. */
export const UNREAD_HOLD_DAYS = 7;
/** Warnings that fail in a row before a run stops trying: the provider is down, not the addresses. */
const WARNING_FAILURES = 20;

/** A final warning this long past its date says nothing any more: a new one is needed. Proposed. */
export const WARNING_EXPIRY_DAYS = 14;
/** How old the fresh read before a removal may be. */
const FRESH_MS = 60_000;

const day = (time: number) => new Date(time).toISOString().slice(0, 10);

const lastUse = (seat: {
  provisionedAt: string;
  lastLoginAt?: string | null;
  lastQueryAt?: string | null;
}) =>
  Math.max(
    ...[seat.provisionedAt, seat.lastLoginAt, seat.lastQueryAt]
      .filter((d): d is string => !!d)
      .map(d => Date.parse(d)),
  );

/**
 * The first day a removal can happen, as told in a warning: the idle days of the policy from the last activity, and
 * never sooner than the delay after the final warning.
 */
export function removalDate(
  seat: {
    provisionedAt: string;
    lastLoginAt?: string;
    lastQueryAt?: string;
  },
  policy: InactivityPolicy,
  warning: Warning,
  now: number,
): string {
  const last = lastUse(seat);
  const finalAt =
    warning === 'warn2' ? now : Math.max(now, last + policy.warn2Days * DAY_MS);
  return day(
    Math.max(
      last + policy.reclaimDays * DAY_MS,
      finalAt + (policy.reclaimDays - policy.warn2Days) * DAY_MS,
    ),
  );
}

/** The plugin's shadow mode, the environment's or gcp-core's: nothing is sent nor written. */
const platformShadow = (
  o: Pick<ActivityDeps, 'config' | 'writesRefused'>,
  group: ManagedGroup,
) =>
  o.config.shadowMode ||
  !!o.writesRefused ||
  (o.config.environments.find(e => e.id === group.env)?.shadowMode ?? true);

/** No warning is told nor recorded, no removal filed: a shadow mode of the plugin, or the inactivity's own. */
const isShadow = (o: ActivityDeps, group: ManagedGroup) =>
  o.config.inactivity.shadowMode || platformShadow(o, group);

/** No removal for inactivity is to come: the job is off, or only says what it would do. */
const nothingPlanned = (config: LookerCoreAdminConfig) =>
  !config.inactivity.enabled || config.inactivity.shadowMode;

const expired = (told: WarningPromise, today: string) =>
  today > day(Date.parse(told.removalNotBefore) + WARNING_EXPIRY_DAYS * DAY_MS);

const cancelWarnings = (o: ActivityDeps, seat: StoredMembership) =>
  o.store.updateSeatIfUnchanged(seat, {
    warn1SentAt: null,
    warn2SentAt: null,
    warning: null,
    status: 'active',
  });

/** No warning stands anymore; what was promised is remembered. */
const withdrawWarnings = (o: ActivityDeps, seat: StoredMembership) =>
  o.store.updateSeatIfUnchanged(seat, {
    warn1SentAt: null,
    warn2SentAt: null,
    status: 'active',
  });

/** The final warning was told, its date has come and its delay has run; a longer setting since then applies too. */
function mayRemove(p: Candidate, now: number): boolean {
  const told = p.seat.warning!;
  const notice = Math.max(
    told.reclaimDays - told.warn2Days,
    p.policy.reclaimDays - p.policy.warn2Days,
  );
  return (
    day(now) >= told.removalNotBefore &&
    now - Date.parse(p.seat.warn2SentAt!) >= notice * DAY_MS &&
    now - p.last >= Math.max(told.reclaimDays, p.policy.reclaimDays) * DAY_MS
  );
}

/** The seat as it is now, or nothing when it was given up, replaced or removed since it was read. */
async function stillThere(o: ActivityDeps, seat: StoredMembership) {
  const current = await o.store.getSeat(seat.groupId, seat.userEmail);
  return current?.id === seat.id ? current : undefined;
}

type Look = ReturnType<typeof freshLook>;

/** Looker read again, per environment, never more than a minute old; a read that failed is not kept. */
function freshLook(
  o: Pick<ActivityDeps, 'lookerFor' | 'config' | 'logger'>,
  now: () => Date,
) {
  const reads = new Map<
    string,
    { at: number; read: ReturnType<typeof freshActivity> }
  >();
  return (group: ManagedGroup, deadline?: number) => {
    const known = reads.get(group.env);
    if (known && now().getTime() - known.at < FRESH_MS) return known.read;
    const client = o.lookerFor(group.env);
    const read =
      typeof client === 'string'
        ? Promise.resolve(undefined)
        : freshActivity(client, o.config, o.logger, deadline);
    const entry = { at: now().getTime(), read };
    reads.set(group.env, entry);
    read.then(seen => {
      if (!seen && reads.get(group.env) === entry) reads.delete(group.env);
    });
    return read;
  };
}

const audited = (
  o: ActivityDeps,
  p: Candidate,
  warning: Warning | 'postponed',
  removalNotBefore: string,
) =>
  o.audit.append({
    actor: ACTOR,
    action: 'looker.inactivity.warning',
    target: p.seat.userEmail,
    dryRun: false,
    details: { groupId: p.group.id, warning, removalNotBefore },
  });

/** What the directory says of an account; a failed lookup is `unknown`. */
const confirmed = (o: Pick<ActivityDeps, 'activityOf'>, email: string) =>
  o.activityOf(email).catch(() => 'unknown' as const);

export async function runLookerActivity(o: ActivityDeps): Promise<JobResult> {
  const now = o.now ?? (() => new Date());
  const counts = {
    seats: 0,
    exceptions: 0,
    notRead: 0,
    neverSeen: 0,
    warned1: 0,
    warned2: 0,
    warningsCancelled: 0,
    notDelivered: 0,
    changedMeanwhile: 0,
    removed: 0,
    removalPending: 0,
    deferred: 0,
    unreadBeforeRemoval: 0,
    unconfirmed: 0,
    wouldWarn: 0,
    wouldRemove: 0,
  };
  if (!o.config.inactivity.enabled) {
    return { summary: { enabled: false, ...counts } };
  }
  const late = () => o.deadline !== undefined && Date.now() >= o.deadline;

  const withdrawn = await withdrawStandingWarnings(o);
  counts.warningsCancelled += withdrawn.warningsCancelled;

  const groups = new Map(
    (await o.store.listGroups({ activeOnly: true })).map(g => [g.id, g]),
  );
  const all = await o.store.listSeats({});
  // An exception that names no seat holder may be mistyped: said by its place, never by the address.
  const unmatchedExceptions = o.config.inactivity.exceptions.flatMap(
    (account, i) =>
      all.some(s => s.userEmail === account)
        ? []
        : [`inactivity.exceptions[${i}]`],
  );
  if (unmatchedExceptions.length) {
    o.logger.warn(
      `${ACTIVITY_JOB}: nobody holds a seat for ${unmatchedExceptions.join(
        ', ',
      )}: check the address`,
    );
  }

  const held = new Map<string, number>();
  /** The seats somebody who waits could be given: idle long enough to be warned, or warned already. */
  const pool: Array<Candidate & { action: Warning | 'remove' | 'wait' }> = [];
  /** The seats whose warning stands. */
  const standing: Array<{
    seat: StoredMembership;
    group: ManagedGroup;
    held?: boolean;
  }> = [];
  const today = day(now().getTime());
  const look = freshLook(o, now);
  /** Seats that cannot be taken for now: the next one has their turn, and the run names them. */
  const notTakeable: Array<Record<string, unknown>> = [];
  const named = (
    seat: StoredMembership,
    group: ManagedGroup,
    reason: 'not_read' | 'unconfirmed' | 'not_named' | 'not_reached',
  ) => {
    if (notTakeable.length < WOULD_LISTED) {
      notTakeable.push({ account: seat.userEmail, group: group.id, reason });
    }
  };
  // A removal already filed is the retries' work: until it ends, its seat is warned of nothing new.
  const filed = new Map(
    (await o.store.listRequests({ statuses: ['approved'] }))
      .filter(r => r.requestType === 'revoke')
      .map(r => [`${r.groupId} ${r.targetEmail}`, r.id]),
  );
  for (const read of all) {
    const group = groups.get(read.groupId);
    if (!group) continue;
    counts.seats += 1;
    held.set(group.env, (held.get(group.env) ?? 0) + 1);
    if (o.config.inactivity.exceptions.includes(read.userEmail)) {
      counts.exceptions += 1;
      // Told and taken back above; in a shadow mode, taken back without a word.
      if (read.warn1SentAt || read.warn2SentAt) {
        if (await withdrawWarnings(o, read)) counts.warningsCancelled += 1;
        else counts.changedMeanwhile += 1;
      }
      continue;
    }
    if (filed.has(`${group.id} ${read.userEmail}`)) {
      counts.removalPending += 1;
      continue;
    }
    const warned = !!(read.warn1SentAt || read.warn2SentAt);
    const policy = o.config.tiers[group.roleTier]?.inactivityPolicy;
    if (!policy) {
      if (warned) standing.push({ seat: read, group });
      continue;
    }
    const unread =
      activityState(
        read.activityReadAt,
        now().getTime(),
        o.config.sync.maxReadAgeDays,
      ) !== 'read';
    const last = lastUse(read);
    if (unread) {
      counts.notRead += 1;
      // A failed read takes nothing back, and for some days warns nobody else in its place. Longer, the seat keeps
      // its warning but no longer the turn.
      if (warned) {
        const lately =
          !!read.activityReadAt &&
          now().getTime() - Date.parse(read.activityReadAt) <
            UNREAD_HOLD_DAYS * DAY_MS;
        standing.push({ seat: read, group, held: !lately });
        if (lately) {
          pool.push({ seat: read, group, policy, last, action: 'wait' });
        } else named(read, group, 'not_read');
      }
      continue;
    }
    if (
      !read.lastLoginAt &&
      !read.lastQueryAt &&
      !o.config.inactivity.reclaimNeverSignedIn
    ) {
      counts.neverSeen += 1;
      if (warned) standing.push({ seat: read, group });
      continue;
    }
    let seat = read;
    const told = seat.warning;
    const stale =
      warned &&
      // No record of what was told, another idleness, or a date long gone (of a removal nothing held back).
      (!told ||
        last > Date.parse(told.idleSince) ||
        (!told.blocked && expired(told, today)));
    if (stale) {
      if (isShadow(o, group)) continue;
      if (!(await cancelWarnings(o, seat))) {
        counts.changedMeanwhile += 1;
        continue;
      }
      counts.warningsCancelled += 1;
      seat = {
        ...seat,
        status: 'active',
        warn1SentAt: undefined,
        warn2SentAt: undefined,
        warning: undefined,
      };
    }
    const candidate = { seat, group, policy, last };
    const isWarned = !!(seat.warn1SentAt || seat.warn2SentAt);
    // An account that holds its removal back serves nobody who waits, until it no longer does.
    if (isWarned && seat.warning?.blocked) {
      const holds = await holdsBack(o, candidate, look);
      if (holds) {
        counts[holds] += 1;
        standing.push({ seat, group, held: true });
        named(
          seat,
          group,
          holds === 'unconfirmed' ? 'unconfirmed' : 'not_named',
        );
        continue;
      }
    }
    if (isWarned) standing.push({ seat, group });
    if (seat.warn2SentAt) {
      const due = mayRemove(candidate, now().getTime());
      pool.push({ ...candidate, action: due ? 'remove' : 'wait' });
      continue;
    }
    const { action } = evaluateInactivity(
      { ...seat, departed: false },
      policy,
      now().getTime(),
    );
    if (action === 'warn1' || action === 'warn2') {
      pool.push({ ...candidate, action });
    } else if (isWarned) pool.push({ ...candidate, action: 'wait' });
  }

  // A seat of an environment that writes nothing comes last, as it frees nothing; then who is warned already, so that a
  // date told is not swapped for another; then the longest idle.
  /** Found unconfirmed when its turn came: warned only if nobody else can take that turn. */
  const demoted = new Set<string>();
  const rank = (p: Candidate) =>
    (demoted.has(p.seat.id) ? 4 : 0) +
    (!o.config.inactivity.shadowMode && platformShadow(o, p.group) ? 2 : 0) +
    (p.seat.warn1SentAt || p.seat.warn2SentAt ? 0 : 1);
  /** Seats the run could not warn: left out, and the next one takes the turn. */
  const unable = new Set<string>();
  const settled = new Set<string>();
  let failures = 0;
  let demand: Awaited<ReturnType<typeof selectForDemand>>;
  // In a shadow mode, the run says who and when; nothing of it counts as a warning.
  const would: Array<Record<string, unknown>> = [];
  for (;;) {
    demand = await selectForDemand(
      o,
      pool
        .filter(p => !unable.has(p.seat.id))
        .sort((a, b) => rank(a) - rank(b) || a.last - b.last)
        .map(p => ({ id: p.seat.id, groupId: p.group.id })),
    );
    const { taken } = demand;
    const next = pool.filter(
      p =>
        taken.has(p.seat.id) &&
        !settled.has(p.seat.id) &&
        (p.action === 'warn1' || p.action === 'warn2'),
    );
    if (!next.length || late() || failures >= WARNING_FAILURES) break;
    for (const p of next.sort((a, b) => a.last - b.last)) {
      if (late() || failures >= WARNING_FAILURES) break;
      const warning = p.action as Warning;
      if (
        !isShadow(o, p.group) &&
        !demoted.has(p.seat.id) &&
        (await confirmed(o, p.seat.userEmail)) !== 'active'
      ) {
        demoted.add(p.seat.id);
        named(p.seat, p.group, 'unconfirmed');
        // Chosen again, when nobody else is, on the next pass.
        break;
      }
      settled.add(p.seat.id);
      if (isShadow(o, p.group)) {
        counts.wouldWarn += 1;
        if (would.length < WOULD_LISTED) {
          would.push({
            account: p.seat.userEmail,
            group: p.group.id,
            idleDays: Math.floor((now().getTime() - p.last) / DAY_MS),
            wouldBeRemovedOnOrAfter: removalDate(
              p.seat,
              p.policy,
              warning,
              now().getTime(),
            ),
          });
        }
        continue;
      }
      const told = await warn(o, p, warning, now(), counts);
      if (told === 'unreachable' || told === 'failed') {
        unable.add(p.seat.id);
        named(p.seat, p.group, 'not_reached');
        // The mail provider down: not the whole list is tried.
        if (told === 'failed') failures += 1;
      } else failures = 0;
    }
  }
  // Every warning of the run is recorded: the summaries of the managers can leave.
  await o.store.releaseNotices(WARNING_FINAL_TEAM, now().toISOString());
  const due: Candidate[] = pool.filter(
    p => demand.taken.has(p.seat.id) && p.action === 'remove',
  );
  // In a shadow mode, also who is idle and nobody waits for: the accounts to check before it is switched on.
  const idle: Array<Record<string, unknown>> = pool
    .filter(p => !demand.taken.has(p.seat.id) && isShadow(o, p.group))
    .slice(0, WOULD_LISTED)
    .map(p => ({
      account: p.seat.userEmail,
      group: p.group.id,
      idleDays: Math.floor((now().getTime() - p.last) / DAY_MS),
    }));
  if (demand.overCap.length) {
    o.logger.warn(
      `${ACTIVITY_JOB}: requests wait in ${demand.overCap.length} group(s) whose cap is below the seats held: no seat is taken back for them`,
    );
  }
  // Nobody waits for these any more: their warnings are taken back and told, the date told remembered.
  for (const s of standing) {
    if (demand.taken.has(s.seat.id) || platformShadow(o, s.group)) continue;
    if (o.config.inactivity.shadowMode) continue;
    if (
      (s.held || unable.has(s.seat.id)) &&
      demand.waiting.has(s.group.roleTier)
    ) {
      continue;
    }
    if (await takeBack(o, s.seat, s.group, { remember: true })) {
      counts.warningsCancelled += 1;
    } else counts.changedMeanwhile += 1;
  }
  await o.store.releaseNotices(WARNING_WITHDRAWN_TEAM, now().toISOString());

  const ceilingOf = (seats: number) =>
    Math.max(1, Math.floor(seats * o.config.inactivity.maxReclaimShare));
  const inAll = ceilingOf(counts.seats);
  const used = new Map<string, number>();
  let usedInAll = 0;
  const deferred: Candidate[] = [];
  let unreadLooker = false;
  // The longest idle first.
  for (const p of due.sort((a, b) => a.last - b.last)) {
    if (late()) break;
    const env = p.group.env;
    const inEnv = ceilingOf(held.get(env)!);
    if ((used.get(env) ?? 0) >= inEnv || usedInAll >= inAll) {
      deferred.push(p);
      continue;
    }
    if (isShadow(o, p.group)) {
      counts.wouldRemove += 1;
    } else {
      const done = await reclaim(o, p, look, counts, today);
      if (done === 'unread') unreadLooker = true;
      if (done !== 'filed') continue;
    }
    used.set(env, (used.get(env) ?? 0) + 1);
    usedInAll += 1;
  }

  counts.deferred = deferred.length;
  const waiting = new Map<string, number>();
  for (const p of deferred) {
    waiting.set(p.group.env, (waiting.get(p.group.env) ?? 0) + 1);
  }
  // Each one who waits gets the date of the run that will reach them.
  const seats = new Map(
    [...held].map(([env, n]) => [env, n - (used.get(env) ?? 0)]),
  );
  for (const { p, run } of schedule(deferred, seats, ceilingOf)) {
    if (late()) break;
    if (!isShadow(o, p.group)) {
      await postpone(o, p, day(now().getTime() + run * DAY_MS), counts);
    }
  }

  const overCeiling = [...waiting].map(([env, left]) => ({
    env,
    deferred: left,
    ceiling: Math.min(ceilingOf(held.get(env)!), inAll),
  }));
  if (overCeiling.length) {
    o.logger.error(
      `${ACTIVITY_JOB}: removal ceiling reached, ${counts.deferred} removals wait: look before they happen`,
    );
  }
  // Recorded as failed so that it is looked at; what could be done was done.
  const error = [
    ...(overCeiling.length ? ['removal_ceiling'] : []),
    ...(unreadLooker ? ['not_read_before_removal'] : []),
  ].join(', ');
  return {
    summary: {
      enabled: true,
      ...counts,
      cut: late(),
      ...(o.config.inactivity.shadowMode ? { inactivityShadow: true } : {}),
      ...(would.length ? { would } : {}),
      ...(idle.length ? { idle } : {}),
      ...(notTakeable.length ? { notTakeable } : {}),
      // Requests nobody can be served: the cap is below the seats held.
      ...(demand.overCap.length ? { overCap: demand.overCap } : {}),
      ...(overCeiling.length ? { overCeiling } : {}),
      ...(unmatchedExceptions.length ? { unmatchedExceptions } : {}),
    },
    ...(error ? { error } : {}),
  };
}

/**
 * The run that reaches each of those who wait, counted from this one: the ceilings of a run applied to the seats that
 * will be left by then. `waiting` is in the order of removal; `seats` are those of each environment.
 */
function schedule(
  waiting: Candidate[],
  seats: Map<string, number>,
  ceilingOf: (seats: number) => number,
) {
  const planned: Array<{ p: Candidate; run: number }> = [];
  let left = waiting;
  for (let run = 1; left.length; run++) {
    const inAll = ceilingOf([...seats.values()].reduce((a, b) => a + b, 0));
    const ceilings = new Map([...seats].map(([env, n]) => [env, ceilingOf(n)]));
    const taken = new Map<string, number>();
    let total = 0;
    left = left.filter(p => {
      const { env } = p.group;
      const inEnv = taken.get(env) ?? 0;
      if (total >= inAll || inEnv >= ceilings.get(env)!) return true;
      taken.set(env, inEnv + 1);
      total += 1;
      planned.push({ p, run });
      return false;
    });
    for (const [env, n] of taken) seats.set(env, seats.get(env)! - n);
  }
  return planned;
}

const describe = (o: Pick<ActivityDeps, 'config'>, group: ManagedGroup) =>
  `${o.config.environments.find(e => e.id === group.env)?.name ?? group.env}, ${
    group.domain
  }, ${o.config.tiers[group.roleTier]?.displayName ?? group.roleTier}`;

/** `unreachable`: no address can be reached; `failed`: not handed over this time. No address is logged. */
async function deliverTo(
  o: Pick<ActivityDeps, 'notifications' | 'link' | 'logger'>,
  to: string,
  subject: string,
  text: string,
): Promise<'sent' | 'unreachable' | 'failed'> {
  try {
    const result = await o.notifications.send({
      to: [to],
      subject,
      text,
      link: o.link,
      topic: 'looker.inactivity',
    });
    if (result.status === 'sent') return 'sent';
    return result.status === 'skipped' && result.reason === 'no-recipient'
      ? 'unreachable'
      : 'failed';
  } catch (e) {
    o.logger.warn(
      `${ACTIVITY_JOB}: a notification failed (${
        e instanceof Error ? e.name : 'unknown error'
      })`,
    );
    return 'failed';
  }
}

/** True only when the message was handed over. */
const send = async (...args: Parameters<typeof deliverTo>) =>
  (await deliverTo(...args)) === 'sent';

const SEEN =
  'Looker can take up to 12 hours to report it: do it at least one day before.';

/** How long the summaries of the managers wait for the last seat, should a job stop on the way: more than a run. */
const SUMMARY_HOLD_MS = 30 * 60_000;

/**
 * Takes back the warnings that must no longer stand, and queues what says it to the person (and to the group manager,
 * told of the final one), in the same transaction as each change: an exception now, or the inactivity switched off or
 * back in its shadow mode. Nothing is sent here: the outbox does, and each manager gets one summary. For an exception
 * the date told is kept, never to be undercut later; otherwise nothing of the old warning counts again. In a shadow
 * mode of the plugin nothing is sent, so nothing is taken back here.
 */
export async function withdrawStandingWarnings(
  o: Pick<ActivityDeps, 'store' | 'config' | 'writesRefused' | 'now'>,
) {
  const counts = { warningsCancelled: 0 };
  const now = o.now ?? (() => new Date());
  const off = nothingPlanned(o.config);
  const standing = (await o.store.listSeats({})).filter(
    s =>
      (s.warn1SentAt || s.warn2SentAt) &&
      (off || o.config.inactivity.exceptions.includes(s.userEmail)),
  );
  if (!standing.length) return counts;
  const groups = new Map(
    (await o.store.listGroups({ activeOnly: true })).map(g => [g.id, g]),
  );
  // A removal somebody asked for still happens: nothing to take back then.
  const asked = await removalsAsked(o.store);
  for (const seat of standing) {
    const group = groups.get(seat.groupId);
    if (!group || platformShadow(o, group)) continue;
    const remember = o.config.inactivity.exceptions.includes(seat.userEmail);
    const written = await takeBack(o, seat, group, { remember, asked });
    if (written) counts.warningsCancelled += 1;
  }
  await o.store.releaseNotices(WARNING_WITHDRAWN_TEAM, now().toISOString());
  return counts;
}

/** Takes back the warnings of one seat and queues what says it, in one transaction; false when the seat changed. */
async function takeBack(
  o: Pick<ActivityDeps, 'store' | 'config' | 'now'>,
  seat: StoredMembership,
  group: ManagedGroup,
  { remember, asked }: { remember: boolean; asked?: Set<string> },
) {
  const now = o.now ?? (() => new Date());
  const at = now().toISOString();
  const vars = {
    env: group.env,
    about: describe(o, group),
    group: group.id,
    account: seat.userEmail,
    seatId: seat.id,
    ...(seat.warning ? { date: seat.warning.removalNotBefore } : {}),
  };
  return o.store.transaction(async tx => {
    const changed = await tx.updateSeatIfUnchanged(seat, {
      warn1SentAt: null,
      warn2SentAt: null,
      status: 'active',
      ...(remember ? {} : { warning: null }),
    });
    if (!changed) return false;
    if (asked?.has(`${group.id} ${seat.userEmail}`)) return true;
    await tx.enqueueAgain({
      event: WARNING_WITHDRAWN,
      requestId: seat.id,
      recipient: seat.userEmail,
      vars,
      at,
    });
    const manager = group.managerEmail;
    if (seat.warn2SentAt && manager && manager !== seat.userEmail) {
      await tx.enqueueAgain({
        event: WARNING_WITHDRAWN_TEAM,
        requestId: seat.id,
        recipient: manager,
        vars,
        at,
        notBefore: new Date(now().getTime() + SUMMARY_HOLD_MS).toISOString(),
      });
    }
    return true;
  });
}

/** Why the removal of a held back account still cannot happen, as the count of the run; nothing when it can. */
async function holdsBack(
  o: ActivityDeps,
  p: Candidate,
  look: Look,
): Promise<'unconfirmed' | 'unreadBeforeRemoval' | undefined> {
  let account: DirectoryActivity;
  try {
    account = await o.activityOf(p.seat.userEmail);
  } catch {
    account = 'unknown';
  }
  if (account !== 'active') return 'unconfirmed';
  const fresh = await look(p.group, o.deadline);
  // Looker not readable at all: the removal itself says so.
  if (!fresh) return undefined;
  const seen = fresh.get(p.seat.userEmail);
  const gone = !seen && !!(p.seat.lastLoginAt || p.seat.lastQueryAt);
  return seen === null || gone ? 'unreadBeforeRemoval' : undefined;
}

/** The seats whose removal somebody asked for, and is still to be written. */
async function removalsAsked(store: LookerStore) {
  const asked = new Set<string>();
  for (const r of await store.listRequests({ statuses: ['approved'] })) {
    if (
      r.requestType === 'revoke' &&
      (await store.removalCause(r.id)) !== 'inactivity'
    ) {
      asked.add(`${r.groupId} ${r.targetEmail}`);
    }
  }
  return asked;
}

async function warn(
  o: ActivityDeps,
  p: Candidate,
  warning: Warning,
  now: Date,
  counts: {
    warned1: number;
    warned2: number;
    notDelivered: number;
    changedMeanwhile: number;
  },
): Promise<'told' | 'unreachable' | 'failed' | 'changed'> {
  if (!(await stillThere(o, p.seat))) {
    counts.changedMeanwhile += 1;
    return 'changed';
  }
  const about = describe(o, p.group);
  // Never sooner than what an earlier warning of the same idleness told.
  const computed = removalDate(p.seat, p.policy, warning, now.getTime());
  const earlier = p.seat.warning;
  const before =
    earlier && Date.parse(earlier.idleSince) >= p.last
      ? earlier.removalNotBefore
      : undefined;
  const date = before && before > computed ? before : computed;
  const sent = await deliverTo(
    o,
    p.seat.userEmail,
    `Your Looker access may be removed on or after ${date}`,
    `No recent use of your Looker access (${about}) is recorded.\nSign in to Looker or run a query before ${date} to keep it; otherwise it is removed on or after that day. ${SEEN}\n`,
  );
  if (sent !== 'sent') {
    // Not told, not recorded: no removal follows a warning nobody got.
    counts.notDelivered += 1;
    return sent;
  }
  const manager = p.group.managerEmail;
  // The manager's word of a final warning is queued with it: one summary a run, sent by the outbox.
  const written = await o.store.transaction(async tx => {
    const changed = await tx.updateSeatIfUnchanged(p.seat, {
      ...(warning === 'warn1'
        ? { warn1SentAt: now.toISOString() }
        : { warn2SentAt: now.toISOString() }),
      warning: {
        idleSince: new Date(p.last).toISOString(),
        removalNotBefore: date,
        warn2Days: p.policy.warn2Days,
        reclaimDays: p.policy.reclaimDays,
      },
      status: 'idle_warned',
    });
    if (
      changed &&
      warning === 'warn2' &&
      manager &&
      manager !== p.seat.userEmail
    ) {
      await tx.enqueueAgain({
        event: WARNING_FINAL_TEAM,
        requestId: p.seat.id,
        recipient: manager,
        vars: {
          env: p.group.env,
          about,
          group: p.group.id,
          account: p.seat.userEmail,
          seatId: p.seat.id,
        },
        at: now.toISOString(),
        notBefore: new Date(now.getTime() + SUMMARY_HOLD_MS).toISOString(),
      });
    }
    return changed;
  });
  if (!written) {
    counts.changedMeanwhile += 1;
    return 'changed';
  }
  counts[warning === 'warn1' ? 'warned1' : 'warned2'] += 1;
  await audited(o, p, warning, date);
  return 'told';
}

/** Who waits for the ceiling gets a later date: recorded first, so that it holds whatever happens to the mail. */
async function postpone(
  o: ActivityDeps,
  p: Candidate,
  date: string,
  counts: { notDelivered: number; changedMeanwhile: number },
) {
  // Due today or before, so any later day is a later date than the one told.
  const told = p.seat.warning!;
  const written = await o.store.updateSeatIfUnchanged(p.seat, {
    warning: { ...told, removalNotBefore: date },
  });
  if (!written) {
    counts.changedMeanwhile += 1;
    return;
  }
  await audited(o, p, 'postponed', date);
  const sent = await send(
    o,
    p.seat.userEmail,
    `Your Looker access may be removed on or after ${date}`,
    `The removal of your unused Looker access (${describe(
      o,
      p.group,
    )}) is now planned on or after ${date}. Sign in to Looker or run a query before then to keep it. ${SEEN}\n`,
  );
  if (!sent) counts.notDelivered += 1;
}

/** A due removal that the account itself holds back: noted once on the warning, reported at each run. */
async function block(o: ActivityDeps, p: Candidate) {
  const told = p.seat.warning!;
  if (told.blocked) return;
  const written = await o.store.updateSeatIfUnchanged(p.seat, {
    warning: { ...told, blocked: true },
  });
  if (!written) return;
  o.logger.warn(
    `${ACTIVITY_JOB}: a removal is held back, the account could not be confirmed: see the audit log`,
  );
  await o.audit.append({
    actor: ACTOR,
    action: 'looker.inactivity.blocked',
    target: p.seat.userEmail,
    dryRun: false,
    details: { groupId: p.group.id },
  });
}

/**
 * For a removal the job filed whose write is retried (#105): whether the seat is still unused. `used` when the account
 * was used since the policy's delay before the filing, became an exception, or the job or the tier's policy is gone.
 */
export function createRemovalRecheck(o: {
  store: LookerStore;
  config: LookerCoreAdminConfig;
  lookerFor: SyncDeps['lookerFor'];
  logger: LoggerService;
  writesRefused?: boolean;
  activityOf?: ActivityDeps['activityOf'];
  now?: () => Date;
}) {
  // Shared by the retries of a run: Looker is read once a minute, not once a removal.
  const look = freshLook(o, o.now ?? (() => new Date()));
  return async (
    removal: {
      id: string;
      groupId: string;
      targetEmail: string;
      createdAt: string;
    },
    deadline?: number,
  ): Promise<SeatUse> => {
    const group = await o.store.getGroup(removal.groupId);
    const seat = await o.store.getSeat(removal.groupId, removal.targetEmail);
    if (!group || !seat) return 'unused';
    const policy = o.config.tiers[group.roleTier]?.inactivityPolicy;
    if (
      nothingPlanned(o.config) ||
      !policy ||
      o.config.inactivity.exceptions.includes(seat.userEmail)
    ) {
      return 'used';
    }
    if (deadline !== undefined && Date.now() >= deadline) return 'unknown';
    const fresh = await look(group, deadline);
    const seen = fresh?.get(seat.userEmail);
    if (!fresh || seen === null) return 'unknown';
    // After the last reading of Looker, just before the removal: the need may have gone meanwhile.
    const { taken } = await selectForDemand(
      o,
      [{ id: seat.id, groupId: group.id }],
      removal.id,
    );
    if (!taken.has(seat.id)) return 'not_needed';
    if (!seen && (seat.lastLoginAt || seat.lastQueryAt)) return 'unnamed';
    const latest = Math.max(
      lastUse(seat),
      lastUse({ ...seat, ...(seen ?? {}) }),
    );
    const idleSince =
      Date.parse(removal.createdAt) - policy.reclaimDays * DAY_MS;
    return latest > idleSince ? 'used' : 'unused';
  };
}

/** `filed`: a removal was filed, so it counts against the ceiling; `unread`: Looker could not be read. */
async function reclaim(
  o: ActivityDeps,
  p: Candidate,
  look: Look,
  counts: {
    removed: number;
    removalPending: number;
    unconfirmed: number;
    unreadBeforeRemoval: number;
    warningsCancelled: number;
    changedMeanwhile: number;
  },
  today: string,
): Promise<'filed' | 'unread' | 'kept'> {
  let account: DirectoryActivity;
  try {
    account = await o.activityOf(p.seat.userEmail);
  } catch {
    account = 'unknown';
  }
  if (account !== 'active') {
    counts.unconfirmed += 1;
    await block(o, p);
    return 'kept';
  }
  const fresh = await look(p.group, o.deadline);
  const seen = fresh?.get(p.seat.userEmail);
  // Not readable now, or an account with a known use that Looker no longer names: no removal.
  if (!fresh || seen === null) {
    counts.unreadBeforeRemoval += 1;
    return 'unread';
  }
  if (!seen && (p.seat.lastLoginAt || p.seat.lastQueryAt)) {
    counts.unreadBeforeRemoval += 1;
    await block(o, p);
    return 'kept';
  }
  const current = await stillThere(o, p.seat);
  if (!current || current.warn2SentAt !== p.seat.warn2SentAt) {
    counts.changedMeanwhile += 1;
    return 'kept';
  }
  const latest = Math.max(
    lastUse(current),
    lastUse({ ...current, ...(seen ?? {}) }),
  );
  if (latest > Date.parse(p.seat.warning!.idleSince)) {
    if (await cancelWarnings(o, current)) counts.warningsCancelled += 1;
    else counts.changedMeanwhile += 1;
    return 'kept';
  }
  // Held back past the date told, and settled now: what was told is old, warn anew at the next run.
  if (current.warning?.blocked && expired(current.warning, today)) {
    if (await cancelWarnings(o, current)) counts.warningsCancelled += 1;
    else counts.changedMeanwhile += 1;
    return 'kept';
  }
  // Looked at again right before: the request may be gone, or a seat freed, since the run began.
  const { taken } = await selectForDemand(o, [
    { id: current.id, groupId: p.group.id },
  ]);
  if (!taken.has(current.id)) return 'kept';
  let status: string;
  try {
    ({ status } = await o.service.createRequest(
      ACTOR,
      {
        requestType: 'revoke',
        groupId: p.group.id,
        targetEmail: p.seat.userEmail,
        justification: `No use for ${p.policy.reclaimDays} days, after notice`,
      },
      { isAdmin: true },
    ));
  } catch (e) {
    // Already filed, or given up meanwhile.
    if (!(e instanceof AccessError)) throw e;
    counts.changedMeanwhile += 1;
    return 'kept';
  }
  if (status !== 'revoked') {
    counts.removalPending += 1;
    return 'filed';
  }
  // The person and the group manager are told by the request's own e-mails (`seatRemoved`), written now or by a retry.
  counts.removed += 1;
  return 'filed';
}
