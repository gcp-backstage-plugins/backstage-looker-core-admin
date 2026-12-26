import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { readLookerCoreAdminConfig } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { Knex } from 'knex';
import { createLookerAuditLog } from '../database/auditLog';
import { LookerStore } from '../database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from '../database/migrations';
import type { LookerApiClient, LookerUser } from '../looker/types';
import { AccessService, type DirectoryActivity } from './AccessService';
import { startJob } from './jobs';
import { runLookerSync, type SyncDeps } from './lookerSync';
import { createMembershipWriter } from './membershipWriter';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

const NOW = Date.parse('2026-06-30T06:00:00.000Z');
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const VIEW = 'env-a:looker-alpha-viewers@example.com';
const GROUP = 'looker-alpha-viewers@example.com';
const user = (n: number) => `user-00${n}@example.com`;

interface Opts {
  offboardDeparted?: boolean;
  maxRemovalShare?: number;
  shadowMode?: boolean;
  directory?: Record<string, DirectoryActivity | 'throw'>;
  users?: LookerUser[] | 'fail';
  activity?: Array<Record<string, unknown>> | 'fail';
  roles?: 'fail';
  fallback?: Record<string, string>;
  activityFields?: Record<string, string>;
  looker?: 'not_configured';
}

const lookerUser = (
  n: number,
  extra: Partial<LookerUser> = {},
): LookerUser => ({
  id: String(n),
  email: user(n),
  isDisabled: false,
  isServiceAccount: false,
  roleIds: ['4'],
  groupIds: [],
  lastLoginAt: ago(3),
  ...extra,
});

describe.each(databases.eachSupportedId())('looker-sync on %p', databaseId => {
  let knex: Knex;
  beforeAll(async () => {
    knex = await databases.init(databaseId);
    await migrateLatest(knex);
  });

  /** Seats for user-001 to user-003, who are the members of the one group. */
  async function setup(opts: Opts = {}) {
    // The groups last: requests and seats refer to them.
    for (const t of Object.values(LOOKER_TABLES).sort(
      (a, b) =>
        Number(a === LOOKER_TABLES.groups) - Number(b === LOOKER_TABLES.groups),
    )) {
      await knex(t).del();
    }
    const r = readLookerCoreAdminConfig(
      {
        shadowMode: opts.shadowMode ?? false,
        environments: [
          {
            id: 'env-a',
            lookerBaseUrl: 'https://looker-a.example.test',
            authentication: 'google-oauth',
          },
        ],
        providers: {
          cloudIdentity: { mode: 'google' },
          directory: { mode: 'gcp-core' },
          ...(opts.activityFields
            ? {
                lookerApi: {
                  activityQuery: {
                    view: 'my_view',
                    fields: opts.activityFields,
                  },
                },
              }
            : {}),
        },
        sync: {
          offboardDeparted: opts.offboardDeparted,
          maxRemovalShare: opts.maxRemovalShare,
        },
        ...(opts.fallback ? { roleTierFallback: opts.fallback } : {}),
        tiers: { viewer: {} },
        governance: {
          managedGroups: [
            {
              env: 'env-a',
              domain: 'domain-alpha',
              roleTier: 'viewer',
              groupEmail: GROUP,
              preApproved: true,
            },
          ],
        },
      },
      { production: false },
    );
    if (!r.configured || !r.config) throw new Error(JSON.stringify(r));
    const config = r.config;
    const store = new LookerStore(knex);
    await store.syncManagedGroups(config.governance.managedGroups);
    const groups = createSimulatedCloudIdentityGroupsClient({
      [GROUP]: [user(1), user(2), user(3)],
    });
    for (const n of [1, 2, 3]) {
      await store.insertMembership({
        userEmail: user(n),
        groupId: VIEW,
        source: 'portal',
        provisionedAt: ago(100),
        status: 'active',
      });
    }
    const logger = mockServices.logger.mock();
    const directory = { ...opts.directory };
    const activityOf = async (email: string) => {
      const a = directory[email] ?? 'active';
      if (a === 'throw') throw new Error('directory down');
      return a;
    };
    const service = new AccessService({
      store,
      config,
      logger,
      activityOf,
      writer: createMembershipWriter({
        groupsClient: groups,
        audit: createLookerAuditLog(knex),
        logger,
        shadowModeFor: () => config.shadowMode,
        getGroup: id => store.getGroup(id),
      }),
    });
    const state = { users: opts.users, activity: opts.activity };
    const query = jest.fn(async () => {
      if (state.activity === 'fail') throw new Error('activity down');
      return state.activity ?? [];
    });
    const client: LookerApiClient = {
      listUsers: async () => {
        if (state.users === 'fail') throw new Error('users down');
        return state.users ?? [1, 2, 3].map(n => lookerUser(n));
      },
      listRoles: async () => {
        if (opts.roles === 'fail') throw new Error('forbidden');
        return [
          {
            id: '4',
            name: 'Viewer',
            permissions: ['access_data'],
            allAccess: false,
          },
        ];
      },
      listRoleGroupIds: async () => [],
      listGroups: async () => [],
      runSystemActivityQuery: query,
    };
    const deps: SyncDeps = {
      store,
      service,
      config,
      groupsClient: groups,
      lookerFor: () => opts.looker ?? client,
      activityOf,
      logger,
      now: () => new Date(NOW),
    };
    const run = () => runLookerSync(deps);
    const seats = () => store.listSeats({ groupId: VIEW });
    const findings = async () =>
      (await store.listOpenFindings('env-a'))
        .map(f => `${f.type} ${f.subjectEmail}`)
        .sort();
    const members = () => [...(groups.state.get(GROUP) ?? [])].sort();
    return {
      deps,
      run,
      seats,
      findings,
      members,
      store,
      query,
      state,
      directory,
      groups,
      logger,
    };
  }
  const envOf = (r: { summary: any }) => r.summary.environments[0];

  it('records the last activity it read, and counts idle days from it', async () => {
    const h = await setup({
      activity: [
        {
          'simulated.user_email': 'User-001@example.com',
          'simulated.last_query_at': '2026-06-29 06:00:00',
          'simulated.query_count_30d': 7,
        },
      ],
      users: [lookerUser(1), lookerUser(2, { lastLoginAt: ago(40) })],
    });
    const result = await h.run();
    const seats = await h.seats();
    expect(seats[0]).toMatchObject({
      lastQueryAt: '2026-06-29T06:00:00.000Z',
      queries30d: 7,
      idleDays: 1,
      activityReadAt: ago(0),
    });
    expect(seats[1].idleDays).toBe(40);
    // Read, and never signed in: idle since the seat was given.
    expect([seats[2].lastLoginAt, seats[2].idleDays]).toEqual([undefined, 100]);
    expect(envOf(result)).toMatchObject({
      users: 'read',
      activity: 'read',
      seats: { total: 3, activityRead: 3, activityNotRead: 0 },
    });
  });

  it.each([
    ['the users', { users: 'fail' as const }],
    ['the activity', { activity: 'fail' as const }],
    ['the client', { looker: 'not_configured' as const }],
  ])('says not read, never zero, without %s', async (_n, opts) => {
    const h = await setup(opts);
    const result = await h.run();
    for (const seat of await h.seats()) {
      expect([seat.idleDays, seat.activityReadAt]).toEqual([
        undefined,
        undefined,
      ]);
    }
    expect(envOf(result).seats).toMatchObject({
      activityRead: 0,
      activityNotRead: 3,
    });
  });

  it('keeps what it read before when a later read fails, with the time of that read', async () => {
    const h = await setup();
    await h.run();
    h.state.activity = 'fail';
    await h.run();
    expect((await h.seats())[0]).toMatchObject({
      idleDays: 3,
      activityReadAt: ago(0),
    });
  });

  it('does not take an unreadable date for no activity', async () => {
    const h = await setup({
      activity: [
        {
          'simulated.user_email': user(1),
          'simulated.last_query_at': 'last Tuesday',
        },
      ],
    });
    const result = await h.run();
    expect((await h.seats())[0].activityReadAt).toBeUndefined();
    expect(envOf(result).seats.activityNotRead).toBe(1);
  });

  it('asks System Activity with the configured view and fields (#32)', async () => {
    const h = await setup({
      activityFields: {
        email: 'u.mail',
        lastLoginAt: 'u.login',
        lastQueryAt: 'u.query',
        queries30d: 'u.count',
      },
    });
    await h.run();
    expect(h.query).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'my_view',
        fields: ['u.mail', 'u.login', 'u.query', 'u.count'],
      }),
    );
  });

  it('uses the role fallback to classify a user (#31)', async () => {
    const h = await setup({ fallback: { viewer: 'developer' } });
    await h.run();
    expect((await h.seats())[0].effectiveTier).toBe('developer');
    expect(await h.findings()).toContain(`tier_mismatch ${user(1)}`);
  });

  it('records drift, and never resolves a finding whose source it could not read', async () => {
    const h = await setup({ users: [1, 2, 3, 9].map(n => lookerUser(n)) });
    await h.groups.addMember(GROUP, user(5));
    await h.run();
    const found = [
      `unmanaged_looker_user ${user(9)}`,
      `unseated_group_member ${user(5)}`,
    ];
    expect(await h.findings()).toEqual(found);
    h.state.users = 'fail';
    jest
      .spyOn(h.groups, 'listMembers')
      .mockRejectedValueOnce(new Error('forbidden'));
    const result = await h.run();
    expect(await h.findings()).toEqual(found);
    expect(envOf(result).groups).toEqual({ read: 0, notRead: 1 });
  });

  it('only reports a departed user by default', async () => {
    const h = await setup({ directory: { [user(1)]: 'inactive' } });
    const result = await h.run();
    expect(await h.findings()).toContain(`departed_user ${user(1)}`);
    expect(await h.seats()).toHaveLength(3);
    expect(h.members()).toContain(user(1));
    expect(result.summary).toMatchObject({
      departed: 1,
      offboarding: { enabled: false, removalsFiled: 0 },
    });
  });

  it('removes a departed user when told to, and only one the directory names', async () => {
    const h = await setup({
      offboardDeparted: true,
      directory: {
        [user(1)]: 'inactive',
        [user(2)]: 'unknown',
        [user(3)]: 'throw',
      },
    });
    const result = await h.run();
    expect(h.members()).toEqual([user(2), user(3)]);
    expect((await h.seats()).map(s => s.userEmail)).toEqual([user(2), user(3)]);
    expect(await h.findings()).toEqual(
      expect.arrayContaining([
        `unconfirmed_account ${user(2)}`,
        `unconfirmed_account ${user(3)}`,
      ]),
    );
    expect(result.summary).toMatchObject({
      offboarding: { removalsFiled: 1 },
    });
  });

  it('removes nothing in shadow mode', async () => {
    const h = await setup({
      shadowMode: true,
      offboardDeparted: true,
      directory: { [user(1)]: 'inactive' },
    });
    const removed = jest.spyOn(h.groups, 'removeMember');
    await h.run();
    await h.run();
    expect(removed).not.toHaveBeenCalled();
    expect(await h.seats()).toHaveLength(3);
    expect(await h.store.listRequests({ statuses: ['approved'] })).toHaveLength(
      1,
    );
  });

  it('writes nothing and fails when more would be removed than the ceiling', async () => {
    const h = await setup({
      offboardDeparted: true,
      directory: { [user(1)]: 'inactive', [user(2)]: 'inactive' },
    });
    const result = await h.run();
    expect(result.error).toBe('removal_ceiling');
    expect(await h.store.listRequests({})).toEqual([]);
    expect(h.members()).toHaveLength(3);
  });

  it('records its run, one at a time, and closes a run that died', async () => {
    const h = await setup();
    const jobs = { knex, store: h.store, logger: h.logger };
    const dead = await h.store.startJobRun('looker-sync', 'schedule');
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    let reached!: () => void;
    const inside = new Promise<void>(r => {
      reached = r;
    });
    const first = await startJob(
      jobs,
      'looker-sync',
      'manual',
      user(1),
      async () => {
        reached();
        await gate;
        return h.run();
      },
    );
    await inside;
    const second = await startJob(
      jobs,
      'looker-sync',
      'schedule',
      undefined,
      () => h.run(),
    );
    await second.done;
    release();
    await first.done;
    const outcome = async (id: string) =>
      (await h.store.getJobRun(id))!.outcome;
    expect([
      await outcome(first.jobRunId),
      await outcome(second.jobRunId),
      await outcome(dead),
    ]).toEqual(['succeeded', 'skipped', 'failed']);
    expect(
      JSON.stringify((await h.store.getJobRun(first.jobRunId))!.summary),
    ).not.toContain('@');
  });
});
