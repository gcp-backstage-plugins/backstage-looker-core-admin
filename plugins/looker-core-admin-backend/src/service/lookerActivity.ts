/**
 * The `looker-activity` job (spec §4.3.2): warns seats nobody uses, then removes them, by each tier's
 * `inactivityPolicy`. Somebody loses an access here, so it does nothing on a doubt:
 *
 * - off unless `lookerCoreAdmin.inactivity.enabled`;
 * - only on an activity read recently (`sync.maxReadAgeDays`): never on one not read or old;
 * - never somebody listed in `inactivity.exceptions`, nor, by default, somebody never seen at all;
 * - a warning is recorded only once delivered, and a removal needs the final one and its full delay;
 * - signing in or querying again cancels the warnings;
 * - an account the directory does not confirm as active is left alone (departures are the sync's work);
 * - a run that would remove more than `inactivity.maxReclaimShare` of the seats does nothing at all;
 * - in shadow mode nothing is sent, recorded nor removed: the run says what it would do.
 *
 * A removal is a request like another, through the shadow boundary, and frees the seat for the waiting list.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { NotificationProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  activityState,
  evaluateInactivity,
  type InactivityPolicy,
  type LookerCoreAdminConfig,
  type ManagedGroup,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { LookerStore, StoredMembership } from '../database/LookerStore';
import { AccessError, type AccessService } from './AccessService';
import type { DirectoryActivity } from './AccessService';
import type { JobResult } from './jobs';

export const ACTIVITY_JOB = 'looker-activity';
const ACTOR = `system:${ACTIVITY_JOB}`;
const DAY_MS = 86_400_000;

export interface ActivityDeps {
  store: LookerStore;
  service: AccessService;
  config: LookerCoreAdminConfig;
  activityOf: (email: string) => Promise<DirectoryActivity>;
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

interface Planned {
  seat: StoredMembership;
  group: ManagedGroup;
  policy: InactivityPolicy;
  action: Warning | 'reclaim' | 'reset_warnings';
}

const day = (time: number) => new Date(time).toISOString().slice(0, 10);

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
  const last = Math.max(
    ...[seat.provisionedAt, seat.lastLoginAt, seat.lastQueryAt]
      .filter((d): d is string => !!d)
      .map(d => Date.parse(d)),
  );
  const finalAt =
    warning === 'warn2' ? now : Math.max(now, last + policy.warn2Days * DAY_MS);
  return day(
    Math.max(
      last + policy.reclaimDays * DAY_MS,
      finalAt + (policy.reclaimDays - policy.warn2Days) * DAY_MS,
    ),
  );
}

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
    removed: 0,
    removalPending: 0,
    unconfirmed: 0,
    wouldWarn: 0,
    wouldRemove: 0,
  };
  if (!o.config.inactivity.enabled) {
    return { summary: { enabled: false, ...counts } };
  }

  const groups = new Map(
    (await o.store.listGroups({ activeOnly: true })).map(g => [g.id, g]),
  );
  const plan: Planned[] = [];
  const held = new Map<string, number>();
  for (const seat of await o.store.listSeats({})) {
    const group = groups.get(seat.groupId);
    if (!group) continue;
    counts.seats += 1;
    held.set(group.env, (held.get(group.env) ?? 0) + 1);
    const policy = o.config.tiers[group.roleTier]?.inactivityPolicy;
    if (!policy || seat.status === 'departed') continue;
    if (o.config.inactivity.exceptions.includes(seat.userEmail)) {
      counts.exceptions += 1;
      continue;
    }
    const read = activityState(
      seat.activityReadAt,
      now().getTime(),
      o.config.sync.maxReadAgeDays,
    );
    if (read !== 'read') {
      counts.notRead += 1;
      continue;
    }
    if (
      !seat.lastLoginAt &&
      !seat.lastQueryAt &&
      !o.config.inactivity.reclaimNeverSignedIn
    ) {
      counts.neverSeen += 1;
      continue;
    }
    const { action } = evaluateInactivity(
      { ...seat, departed: false },
      policy,
      now().getTime(),
    );
    if (action !== 'none') plan.push({ seat, group, policy, action });
  }

  // A removal already filed is the retries' work, not a new one.
  const filed = new Set(
    (await o.store.listRequests({ statuses: ['approved'] }))
      .filter(r => r.requestType === 'revoke')
      .map(r => `${r.groupId} ${r.targetEmail}`),
  );
  const removals = plan.filter(p => {
    if (p.action !== 'reclaim') return false;
    if (!filed.has(`${p.group.id} ${p.seat.userEmail}`)) return true;
    counts.removalPending += 1;
    return false;
  });

  const ceilingOf = (seats: number) =>
    Math.max(1, Math.floor(seats * o.config.inactivity.maxReclaimShare));
  const over = [...held]
    .map(([env, seats]) => ({
      env: env as string | undefined,
      removals: removals.filter(p => p.group.env === env).length,
      ceiling: ceilingOf(seats),
    }))
    .concat({
      env: undefined,
      removals: removals.length,
      ceiling: ceilingOf(counts.seats),
    })
    .filter(c => c.removals > c.ceiling);
  if (over.length > 0) {
    o.logger.error(
      `${ACTIVITY_JOB}: removal ceiling, nothing done: ${over
        .map(c => `${c.removals} removals over ${c.ceiling}`)
        .join(', ')}`,
    );
    return {
      summary: { enabled: true, ...counts, overCeiling: over },
      error: 'removal_ceiling',
    };
  }

  let cut = false;
  for (const p of plan) {
    if (o.deadline !== undefined && Date.now() >= o.deadline) {
      cut = true;
      break;
    }
    const shadow =
      o.config.shadowMode ||
      !!o.writesRefused ||
      (o.config.environments.find(e => e.id === p.group.env)?.shadowMode ??
        true);
    if (p.action === 'reset_warnings') {
      await o.store.updateMembership(p.seat.id, {
        warn1SentAt: null,
        warn2SentAt: null,
        status: 'active',
      });
      counts.warningsCancelled += 1;
    } else if (p.action === 'reclaim') {
      if (filed.has(`${p.group.id} ${p.seat.userEmail}`)) continue;
      if (shadow) counts.wouldRemove += 1;
      else await reclaim(o, p, counts);
    } else if (shadow) {
      counts.wouldWarn += 1;
    } else {
      await warn(o, p, p.action, now(), counts);
    }
  }
  return { summary: { enabled: true, ...counts, cut } };
}

const describe = (o: ActivityDeps, group: ManagedGroup) =>
  `${o.config.environments.find(e => e.id === group.env)?.name ?? group.env}, ${
    group.domain
  }, ${o.config.tiers[group.roleTier]?.displayName ?? group.roleTier}`;

/** True only when the message was handed over; no address is logged. */
async function send(
  o: ActivityDeps,
  to: string,
  subject: string,
  text: string,
): Promise<boolean> {
  try {
    const result = await o.notifications.send({
      to: [to],
      subject,
      text,
      link: o.link,
      topic: 'looker.inactivity',
    });
    return result.status === 'sent';
  } catch (e) {
    o.logger.warn(
      `${ACTIVITY_JOB}: a notification failed (${
        e instanceof Error ? e.name : 'unknown error'
      })`,
    );
    return false;
  }
}

async function warn(
  o: ActivityDeps,
  p: Planned,
  warning: Warning,
  now: Date,
  counts: { warned1: number; warned2: number; notDelivered: number },
) {
  const about = describe(o, p.group);
  const date = removalDate(p.seat, p.policy, warning, now.getTime());
  const told = await send(
    o,
    p.seat.userEmail,
    `Your Looker access may be removed on or after ${date}`,
    `No recent use of your Looker access (${about}) is recorded.\nSign in to Looker or run a query before ${date} to keep it; otherwise it is removed on or after that day.\n`,
  );
  if (!told) {
    // Not told, not recorded: no removal follows a warning nobody got.
    counts.notDelivered += 1;
    return;
  }
  await o.store.updateMembership(p.seat.id, {
    ...(warning === 'warn1'
      ? { warn1SentAt: now.toISOString() }
      : { warn2SentAt: now.toISOString() }),
    status: 'idle_warned',
  });
  counts[warning === 'warn1' ? 'warned1' : 'warned2'] += 1;
  const manager = p.group.managerEmail;
  if (warning === 'warn2' && manager && manager !== p.seat.userEmail) {
    await send(
      o,
      manager,
      `A Looker seat of your team may be removed on or after ${date}`,
      `${p.seat.userEmail} has no recent use of Looker recorded (${about}). The seat is removed on or after ${date} unless they use it.\n`,
    );
  }
}

async function reclaim(
  o: ActivityDeps,
  p: Planned,
  counts: { removed: number; removalPending: number; unconfirmed: number },
) {
  let account: DirectoryActivity;
  try {
    account = await o.activityOf(p.seat.userEmail);
  } catch {
    account = 'unknown';
  }
  if (account !== 'active') {
    counts.unconfirmed += 1;
    return;
  }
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
    return;
  }
  if (status !== 'revoked') {
    counts.removalPending += 1;
    return;
  }
  counts.removed += 1;
  const about = describe(o, p.group);
  await send(
    o,
    p.seat.userEmail,
    'Your Looker access was removed',
    `Your Looker access (${about}) was removed because it was not used. You can ask for it again.\n`,
  );
  const manager = p.group.managerEmail;
  if (manager && manager !== p.seat.userEmail) {
    await send(
      o,
      manager,
      'A Looker seat of your team was removed',
      `The access of ${p.seat.userEmail} (${about}) was removed because it was not used.\n`,
    );
  }
}
