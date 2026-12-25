import { detectDrift, DriftSnapshot, reconcileFindings } from './drift';
import type { LicenceTierOrNone } from './licenceTier';

// A mutable snapshot for the tests that add rows; structurally a DriftSnapshot.
type TestSnapshot = Omit<
  DriftSnapshot,
  'groups' | 'lookerUsers' | 'iamBindings'
> & {
  groups: Array<{
    id: string;
    licenceTier: 'viewer' | 'developer';
    members: Array<{ email: string; since?: string; seated?: boolean }>;
  }>;
  lookerUsers: Array<{
    email: string;
    effectiveTier: LicenceTierOrNone;
    isDisabled: boolean;
    isServiceAccount: boolean;
    lastLoginAt?: string;
  }>;
  iamBindings?: Array<{ role: string; member: string }>;
};

const NOW = Date.parse('2026-06-30T06:00:00Z');
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW - n * DAY).toISOString();

function snapshot(overrides: Partial<TestSnapshot> = {}): TestSnapshot {
  return {
    env: 'env-a',
    graceDays: 14,
    excludedEmails: ['looker-api@example.com'],
    groups: [
      {
        id: 'gV',
        licenceTier: 'viewer',
        members: [{ email: 'user-001@example.com', since: daysAgo(100) }],
      },
      {
        id: 'gD',
        licenceTier: 'developer',
        members: [{ email: 'user-002@example.com', since: daysAgo(100) }],
      },
    ],
    lookerUsers: [
      {
        email: 'user-001@example.com',
        effectiveTier: 'viewer',
        isDisabled: false,
        isServiceAccount: false,
        lastLoginAt: daysAgo(2),
      },
      {
        email: 'user-002@example.com',
        effectiveTier: 'developer',
        isDisabled: false,
        isServiceAccount: false,
        lastLoginAt: daysAgo(2),
      },
    ],
    iamBindings: [
      {
        role: 'roles/looker.instanceUser',
        member: 'group:looker-alpha-viewers@example.com',
      },
    ],
    recentRemovals: [],
    ...(overrides as Partial<TestSnapshot>),
  };
}

const types = (s: DriftSnapshot) =>
  detectDrift(s, NOW).findings.map(f => `${f.type}:${f.subjectEmail}`);

describe('detectDrift', () => {
  it('finds nothing on a clean snapshot', () => {
    expect(detectDrift(snapshot(), NOW)).toEqual({
      findings: [],
      pendingSignIn: [],
    });
  });

  it('flags a paid Looker user backed by no managed group', () => {
    const s = snapshot();
    s.lookerUsers.push({
      email: 'user-009@example.com',
      effectiveTier: 'standard',
      isDisabled: false,
      isServiceAccount: false,
    });
    expect(types(s)).toEqual(['unmanaged_looker_user:user-009@example.com']);
  });

  it('excludes service accounts, disabled users, the API user and users without a seat', () => {
    const s = snapshot();
    s.lookerUsers.push(
      {
        email: 'sa@example.com',
        effectiveTier: 'developer',
        isDisabled: false,
        isServiceAccount: true,
      },
      {
        email: 'gone@example.com',
        effectiveTier: 'viewer',
        isDisabled: true,
        isServiceAccount: false,
      },
      {
        email: 'looker-api@example.com',
        effectiveTier: 'standard',
        isDisabled: false,
        isServiceAccount: false,
      },
      {
        email: 'none@example.com',
        effectiveTier: 'none',
        isDisabled: false,
        isServiceAccount: false,
      },
    );
    expect(types(s)).toEqual([]);
  });

  it('reports a user removed from a group who has not signed in since as pending sign-in, not drift', () => {
    const s = snapshot({
      recentRemovals: [
        { email: 'user-010@example.com', removedAt: daysAgo(1) },
      ],
    });
    s.lookerUsers.push({
      email: 'user-010@example.com',
      effectiveTier: 'viewer',
      isDisabled: false,
      isServiceAccount: false,
      lastLoginAt: daysAgo(3),
    });
    expect(detectDrift(s, NOW)).toEqual({
      findings: [],
      pendingSignIn: ['user-010@example.com'],
    });
  });

  it('flags a direct user binding of a Looker role in the project IAM policy', () => {
    const s = snapshot();
    s.iamBindings!.push({
      role: 'roles/looker.instanceUser',
      member: 'user:User-011@example.com',
    });
    s.iamBindings!.push({
      role: 'roles/viewer',
      member: 'user:user-012@example.com',
    });
    expect(types(s)).toEqual(['direct_iam_binding:user-011@example.com']);
  });

  it('flags a group member who never signed in after the grace period', () => {
    const s = snapshot();
    s.groups[0].members.push(
      { email: 'user-013@example.com', since: daysAgo(20) },
      { email: 'user-014@example.com', since: daysAgo(5) },
    );
    expect(types(s)).toEqual(['orphaned_group_member:user-013@example.com']);
  });

  it('flags a member whose effective tier is above every tier its groups grant', () => {
    const s = snapshot();
    s.lookerUsers[0].effectiveTier = 'developer';
    expect(types(s)).toEqual(['tier_mismatch:user-001@example.com']);
    const below = snapshot();
    below.lookerUsers[1].effectiveTier = 'viewer';
    expect(types(below)).toEqual([]);
  });

  it('reports a user removed from a higher group, still in a lower one, as pending sign-in until they sign in', () => {
    const s = snapshot({
      recentRemovals: [
        { email: 'user-001@example.com', removedAt: daysAgo(1) },
      ],
    });
    s.lookerUsers[0].effectiveTier = 'developer';
    s.lookerUsers[0].lastLoginAt = daysAgo(3);
    expect(detectDrift(s, NOW)).toEqual({
      findings: [],
      pendingSignIn: ['user-001@example.com'],
    });
    // Signed in after the removal: the higher roles should be gone, so it is drift again.
    s.lookerUsers[0].lastLoginAt = daysAgo(0.5);
    expect(types(s)).toEqual(['tier_mismatch:user-001@example.com']);
  });

  it('flags an unmanaged user who signed in after being removed', () => {
    const s = snapshot({
      recentRemovals: [
        { email: 'user-010@example.com', removedAt: daysAgo(3) },
      ],
    });
    s.lookerUsers.push({
      email: 'user-010@example.com',
      effectiveTier: 'viewer',
      isDisabled: false,
      isServiceAccount: false,
      lastLoginAt: daysAgo(1),
    });
    expect(types(s)).toEqual(['unmanaged_looker_user:user-010@example.com']);
  });

  it('flags a direct user binding of every role that grants sign-in, whatever the prefix case', () => {
    const s = snapshot();
    s.iamBindings!.push(
      { role: 'roles/looker.viewer', member: 'user:user-020@example.com' },
      { role: 'roles/looker.admin', member: 'User:user-021@example.com' },
      {
        role: 'roles/looker.schemaViewer',
        member: 'user:user-022@example.com',
      },
    );
    expect(types(s)).toEqual([
      'direct_iam_binding:user-020@example.com',
      'direct_iam_binding:user-021@example.com',
    ]);
  });

  it('never reports the excluded API user, nor a member whose join date is unknown, as orphaned', () => {
    const s = snapshot();
    s.groups[0].members.push(
      { email: 'looker-api@example.com', since: daysAgo(100) },
      { email: 'user-015@example.com' },
    );
    expect(types(s)).toEqual([]);
  });

  it('flags a group member without a seat, whatever their sign-in history (#47)', () => {
    const s = snapshot();
    // user-001 signed in two days ago and holds no seat; user-030 never did; user-031 was never asked about.
    s.groups[0].members[0].seated = false;
    s.groups[0].members.push(
      { email: 'user-030@example.com', since: daysAgo(100), seated: false },
      { email: 'user-031@example.com', since: daysAgo(1) },
      { email: 'looker-api@example.com', seated: false },
    );
    s.groups[1].members[0].seated = true;
    expect(types(s)).toEqual([
      'orphaned_group_member:user-030@example.com',
      'unseated_group_member:user-001@example.com',
      'unseated_group_member:user-030@example.com',
    ]);
    expect(
      detectDrift(s, NOW).findings.find(
        f => f.subjectEmail === 'user-001@example.com',
      )!.details,
    ).toEqual({ groupId: 'gV' });
  });

  it('skips the IAM check when no policy was read', () => {
    expect(types(snapshot({ iamBindings: undefined }))).toEqual([]);
  });
});

describe('reconcileFindings', () => {
  const finding = (subjectEmail: string) => ({
    env: 'env-a',
    type: 'unmanaged_looker_user' as const,
    subjectEmail,
    details: {},
  });

  it('opens new findings, refreshes seen ones and resolves gone ones', () => {
    const open = [
      {
        key: 'env-a|unmanaged_looker_user|a@example.com',
        firstSeenAt: daysAgo(3),
        lastSeenAt: daysAgo(1),
      },
      {
        key: 'env-a|unmanaged_looker_user|b@example.com',
        firstSeenAt: daysAgo(3),
        lastSeenAt: daysAgo(1),
      },
    ];
    const plan = reconcileFindings(
      open,
      [finding('a@example.com'), finding('c@example.com')],
      'env-a',
      NOW,
    );
    expect(plan.toOpen.map(f => f.key)).toEqual([
      'env-a|unmanaged_looker_user|c@example.com',
    ]);
    expect(plan.toRefresh).toEqual([
      'env-a|unmanaged_looker_user|a@example.com',
    ]);
    expect(plan.toResolve).toEqual([
      'env-a|unmanaged_looker_user|b@example.com',
    ]);
  });

  it('only resolves findings of the environment being reconciled', () => {
    const open = [
      {
        key: 'env-b|unmanaged_looker_user|a@example.com',
        firstSeenAt: daysAgo(3),
        lastSeenAt: daysAgo(1),
      },
    ];
    expect(reconcileFindings(open, [], 'env-a', NOW).toResolve).toEqual([]);
  });
});
