import { normalizeEmail } from '../model/types';
import type { DriftFindingType, LicenceTier } from '../model/types';
import type { LicenceTierOrNone } from './licenceTier';

const DAY_MS = 86_400_000;
const RANK: Record<LicenceTierOrNone, number> = {
  none: 0,
  viewer: 1,
  standard: 2,
  developer: 3,
};
// Predefined IAM roles that include `looker.instances.login`, i.e. let a principal sign in to the instance
// (https://docs.cloud.google.com/looker/docs/looker-core-access-control). Only managed groups may hold them (spec §3.1).
const SIGN_IN_ROLES = new Set([
  'roles/looker.instanceUser',
  'roles/looker.viewer',
  'roles/looker.admin',
]);

/**
 * What the sync job read for one environment (spec §4.3 `looker-sync`).
 *
 * @public
 */
export interface DriftSnapshot {
  env: string;
  graceDays: number;
  /** Accounts never reported (the API user itself). */
  excludedEmails: readonly string[];
  groups: ReadonlyArray<{
    id: string;
    licenceTier: LicenceTier;
    /**
     * `since`: when the member joined (or was first seen by the sync); absent: never reported as orphaned.
     * `seated`: whether the plugin holds (or has reserved) a seat for the member in this group; `false` is reported,
     * absent is not.
     */
    members: ReadonlyArray<{
      email: string;
      since?: string;
      seated?: boolean;
    }>;
  }>;
  lookerUsers: ReadonlyArray<{
    email: string;
    effectiveTier: LicenceTierOrNone;
    isDisabled: boolean;
    isServiceAccount: boolean;
    lastLoginAt?: string;
  }>;
  /** Bindings of the instance project's IAM policy; `undefined` when not read (check disabled). */
  iamBindings?: ReadonlyArray<{ role: string; member: string }>;
  /** Members removed by the plugin recently: their Looker roles change at their next sign-in (ADR 0002 fact 4). */
  recentRemovals: ReadonlyArray<{ email: string; removedAt: string }>;
}

/** @public */
export interface DriftFinding {
  env: string;
  type: DriftFindingType;
  subjectEmail: string;
  details: Record<string, unknown>;
}

/** @public */
export interface DriftResult {
  findings: DriftFinding[];
  /** Users still holding Looker access only until their next sign-in: expected, not drift. */
  pendingSignIn: string[];
}

/** Identity of a finding across runs. @public */
export function driftFindingKey(f: {
  env: string;
  type: DriftFindingType;
  subjectEmail: string;
}): string {
  return `${f.env}|${f.type}|${f.subjectEmail}`;
}

/**
 * Detects the access that bypasses the managed groups (pure). See spec §3.1 and ADR 0002.
 *
 * @public
 */
export function detectDrift(s: DriftSnapshot, now: number): DriftResult {
  const findings: DriftFinding[] = [];
  const pendingSignIn: string[] = [];
  const excluded = new Set(s.excludedEmails.map(normalizeEmail));
  const expected = new Map<string, number>();
  for (const group of s.groups) {
    for (const member of group.members) {
      const email = normalizeEmail(member.email);
      expected.set(
        email,
        Math.max(expected.get(email) ?? 0, RANK[group.licenceTier]),
      );
    }
  }
  const users = new Map(s.lookerUsers.map(u => [normalizeEmail(u.email), u]));
  const removedAt = new Map(
    s.recentRemovals.map(r => [
      normalizeEmail(r.email),
      Date.parse(r.removedAt),
    ]),
  );
  const add = (
    type: DriftFindingType,
    subjectEmail: string,
    details: Record<string, unknown> = {},
  ) => findings.push({ env: s.env, type, subjectEmail, details });

  /** Removed by the plugin and not signed in since: Looker still shows the old roles until the next sign-in. */
  const awaitingSignIn = (email: string, user: { lastLoginAt?: string }) => {
    const removed = removedAt.get(email);
    if (removed === undefined) return false;
    const lastLogin = user.lastLoginAt
      ? Date.parse(user.lastLoginAt)
      : Number.NaN;
    return Number.isNaN(lastLogin) || lastLogin < removed;
  };

  for (const [email, user] of users) {
    if (
      user.isDisabled ||
      user.isServiceAccount ||
      excluded.has(email) ||
      user.effectiveTier === 'none'
    )
      continue;
    const granted = expected.get(email);
    const over = granted === undefined || RANK[user.effectiveTier] > granted;
    if (!over) continue;
    if (awaitingSignIn(email, user)) {
      pendingSignIn.push(email);
    } else if (granted === undefined) {
      add('unmanaged_looker_user', email, {
        effectiveTier: user.effectiveTier,
      });
    } else {
      add('tier_mismatch', email, { effectiveTier: user.effectiveTier });
    }
  }

  for (const binding of s.iamBindings ?? []) {
    const [kind, ...rest] = binding.member.split(':');
    if (
      SIGN_IN_ROLES.has(binding.role) &&
      kind.toLowerCase() === 'user' &&
      rest.length
    ) {
      add('direct_iam_binding', normalizeEmail(rest.join(':')), {
        role: binding.role,
      });
    }
  }

  const orphaned = new Set<string>();
  for (const group of s.groups) {
    for (const member of group.members) {
      const email = normalizeEmail(member.email);
      // Without a join date the grace period cannot be shown to be over: the sync passes the first-seen time.
      const since = member.since ? Date.parse(member.since) : Number.NaN;
      const old = !Number.isNaN(since) && now - since >= s.graceDays * DAY_MS;
      if (
        old &&
        !excluded.has(email) &&
        !users.get(email)?.lastLoginAt &&
        !orphaned.has(email)
      ) {
        orphaned.add(email);
        add('orphaned_group_member', email, { groupId: group.id });
      }
    }
  }

  // A member of the group whom no seat accounts for (a removal Cloud Identity refused, a manual add): the group
  // holds more members than the seats counted, whatever the sign-in history (#47).
  const unseated = new Set<string>();
  for (const group of s.groups) {
    for (const member of group.members) {
      const email = normalizeEmail(member.email);
      if (
        member.seated === false &&
        !excluded.has(email) &&
        !unseated.has(email)
      ) {
        unseated.add(email);
        add('unseated_group_member', email, { groupId: group.id });
      }
    }
  }

  findings.sort((a, b) => (driftFindingKey(a) < driftFindingKey(b) ? -1 : 1));
  return { findings, pendingSignIn: pendingSignIn.sort() };
}

/** @public */
export interface OpenFinding {
  key: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** @public */
export interface FindingsPlan {
  toOpen: Array<DriftFinding & { key: string }>;
  toRefresh: string[];
  toResolve: string[];
}

/**
 * Reconciles the open findings of one environment with a fresh detection: new ones open, seen ones get `lastSeenAt`
 * refreshed, missing ones resolve. Findings of other environments are left alone.
 *
 * @public
 */
export function reconcileFindings(
  open: readonly OpenFinding[],
  detected: readonly DriftFinding[],
  env: string,
  _now: number,
): FindingsPlan {
  const openKeys = new Set(open.map(f => f.key));
  const detectedKeys = new Set<string>();
  const toOpen: FindingsPlan['toOpen'] = [];
  const toRefresh: string[] = [];
  for (const finding of detected) {
    const key = driftFindingKey(finding);
    if (detectedKeys.has(key)) continue;
    detectedKeys.add(key);
    if (openKeys.has(key)) toRefresh.push(key);
    else toOpen.push({ ...finding, key });
  }
  const toResolve = open
    .map(f => f.key)
    .filter(key => key.startsWith(`${env}|`) && !detectedKeys.has(key));
  return { toOpen, toRefresh, toResolve };
}
