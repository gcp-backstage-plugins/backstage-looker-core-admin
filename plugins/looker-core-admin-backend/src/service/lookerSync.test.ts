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
import {
  ACTIVITY_ROW_LIMIT,
  createDepartureCheck,
  runLookerSync,
  type SyncDeps,
} from './lookerSync';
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
  /** Further seat holders of the first group. */
  moreSeats?: number;
  maxRemovalShare?: number;
  shadowMode?: boolean;
  directory?: Record<string, DirectoryActivity | 'throw'>;
  users?: LookerUser[] | 'fail';
  activity?: Array<Record<string, unknown>> | 'fail';
  roles?: 'fail';
  fallback?: Record<string, string>;
  activityFields?: Record<string, string>;
  looker?: 'not_configured';
  /** A second environment, `env-b`, with user-004 to user-006. */
  twoEnvs?: boolean;
  /** `env-a` has no Looker client. */
  noLookerInA?: boolean;
  maxReadAgeDays?: number;
}
const GROUP_B = 'looker-beta-viewers@example.com';
const VIEW_B = 'env-b:looker-beta-viewers@example.com';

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
        environments: ['env-a', ...(opts.twoEnvs ? ['env-b'] : [])].map(id => ({
          id,
          lookerBaseUrl: `https://looker-${id}.example.test`,
          authentication: 'google-oauth',
        })),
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
          ...(opts.maxReadAgeDays === undefined
            ? {}
            : { maxReadAgeDays: opts.maxReadAgeDays }),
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
            ...(opts.twoEnvs
              ? [
                  {
                    env: 'env-b',
                    domain: 'domain-beta',
                    roleTier: 'viewer',
                    groupEmail: GROUP_B,
                    preApproved: true,
                  },
                ]
              : []),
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
      [GROUP_B]: [user(4), user(5), user(6)],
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
    for (const n of opts.twoEnvs ? [4, 5, 6] : []) {
      await store.insertMembership({
        userEmail: user(n),
        groupId: VIEW_B,
        source: 'portal',
        provisionedAt: ago(100),
        status: 'active',
      });
    }
    for (let n = 7; n < 7 + (opts.moreSeats ?? 0); n += 1) {
      await groups.addMember(GROUP, user(n));
      await store.insertMembership({
        userEmail: user(n),
        groupId: VIEW,
        source: 'portal',
        provisionedAt: ago(100),
        status: 'active',
      });
    }
    const clock = { now: NOW };
    const logger = mockServices.logger.mock();
    const directory = { ...opts.directory };
    const activityOf = async (email: string) => {
      const a = directory[email] ?? 'active';
      if (a === 'throw') throw new Error('directory down');
      return a;
    };
    const service = new AccessService({
      stillUnused: async () => 'unused',
      store,
      config,
      logger,
      activityOf,
      departureStands: createDepartureCheck({
        store,
        config,
        activityOf,
        now: () => new Date(clock.now),
      }),
      now: () => new Date(clock.now),
      writer: createMembershipWriter({
        groupsClient: groups,
        audit: createLookerAuditLog(knex),
        logger,
        shadowModeFor: () => config.shadowMode,
        getGroup: id => store.getGroup(id),
      }),
    });
    const state = { users: opts.users, activity: opts.activity };
    const query = jest.fn(async (_q?: unknown) => {
      if (state.activity === 'fail') throw new Error('activity down');
      // One row per account by default, with no date: an answer for nobody is a failed read.
      return (
        state.activity ??
        [1, 2, 3, 4, 5, 6].map(
          n => ({ 'simulated.user_email': user(n) } as Record<string, unknown>),
        )
      );
    });
    const client: LookerApiClient = {
      listUsers: async () => {
        if (state.users === 'fail') throw new Error('users down');
        return state.users ?? [1, 2, 3, 4, 5, 6].map(n => lookerUser(n));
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
      lookerFor: env =>
        opts.looker ??
        (opts.noLookerInA && env === 'env-a' ? 'not_configured' : client),
      activityOf,
      logger,
      now: () => new Date(clock.now),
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
      clock,
      client,
    };
  }
  const envOf = (r: { summary: any }) => r.summary.environments[0];

  /** A departure counts at the second reading, a later one: the result of that run. */
  async function twice(h: Awaited<ReturnType<typeof setup>>) {
    await h.run();
    h.clock.now += 2 * 3_600_000;
    return h.run();
  }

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

  it('takes back what must no longer stand before it retries anything', async () => {
    const h = await setup();
    const order: string[] = [];
    const retry = h.deps.service.retryApproved.bind(h.deps.service);
    jest
      .spyOn(h.deps.service, 'retryApproved')
      .mockImplementation(async (...args) => {
        order.push('retry');
        return retry(...args);
      });
    await runLookerSync({
      ...h.deps,
      beforeRetries: async () => {
        order.push('withdraw');
      },
    });
    expect(order).toEqual(['withdraw', 'retry']);
  });

  it('gives the retries of removals a time limit of their own', async () => {
    const h = await setup();
    const retried = jest.spyOn(h.deps.service, 'retryApproved');
    await h.run();
    expect(retried).toHaveBeenCalledWith(
      'system:looker-sync',
      expect.any(Number),
    );
    const [, deadline] = retried.mock.calls[0];
    expect(deadline! - Date.now()).toBeLessThanOrEqual(5 * 60_000);
  });

  it('hands a large group to the database a thousand rows at a time', async () => {
    const h = await setup();
    const many = Array.from({ length: 2500 }, (_, i) => ({
      email: `m${i}@example.com`,
      type: 'USER' as const,
    }));
    jest
      .spyOn(h.groups, 'listMembers')
      .mockImplementation(async () => many as any);
    const sizes: number[] = [];
    const seen = (q: { bindings?: unknown[] }) =>
      sizes.push(q.bindings?.length ?? 0);
    knex.on('query', seen);
    await h.run();
    knex.removeListener('query', seen);
    // At most eight values a row.
    expect(Math.max(...sizes)).toBeLessThanOrEqual(8000);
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
      activity: [{ 'u.mail': user(1) }],
    });
    await h.run();
    expect(h.query).toHaveBeenCalledWith(
      expect.objectContaining({
        view: 'my_view',
        fields: ['u.mail', 'u.login', 'u.query'],
      }),
    );
    expect(h.query).toHaveBeenCalledWith(
      expect.objectContaining({ fields: ['u.mail', 'u.count'] }),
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

  it('removes a departed user by default', async () => {
    const h = await setup({ directory: { [user(1)]: 'inactive' } });
    const result = await twice(h);
    expect(h.members()).not.toContain(user(1));
    expect(result.summary).toMatchObject({
      offboarding: { enabled: true, removalsFiled: 1 },
    });
  });

  it('removes nobody when the directory knows nobody: an empty directory is not a departure', async () => {
    const h = await setup({
      directory: {
        [user(1)]: 'unknown',
        [user(2)]: 'unknown',
        [user(3)]: 'unknown',
      },
    });
    const result = await h.run();
    expect(await h.seats()).toHaveLength(3);
    expect(result.summary).toMatchObject({
      departed: 0,
      offboarding: { removalsFiled: 0 },
    });
  });

  it('only reports a departed user when told to', async () => {
    const h = await setup({
      offboardDeparted: false,
      directory: { [user(1)]: 'inactive' },
    });
    const result = await twice(h);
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
      moreSeats: 9,
      directory: {
        [user(1)]: 'inactive',
        [user(2)]: 'unknown',
        [user(3)]: 'throw',
      },
    });
    const result = await twice(h);
    expect(h.members()).toContain(user(2));
    expect(h.members()).not.toContain(user(1));
    expect(await h.seats()).toHaveLength(11);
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
    await twice(h);
    expect(removed).not.toHaveBeenCalled();
    expect(await h.seats()).toHaveLength(3);
    // Nothing waits to be written when shadow mode goes off.
    expect(await h.store.listRequests({})).toEqual([]);
  });

  it('writes nothing and fails when more would be removed than the ceiling', async () => {
    const h = await setup({
      moreSeats: 17,
      directory: Object.fromEntries(
        [1, 2, 3, 7].map(n => [user(n), 'inactive' as const]),
      ),
    });
    const result = await twice(h);
    expect(result.error).toBe('removal_ceiling');
    expect(await h.store.listRequests({})).toEqual([]);
    expect(h.members()).toHaveLength(20);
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

  const row = (n: number, over: Record<string, unknown> = {}) => ({
    'simulated.user_email': user(n),
    ...over,
  });
  const after = <T>(ms: number, value: T) =>
    new Promise<T>(r => setTimeout(r, ms, value));
  const viaJob = async (h: Awaited<ReturnType<typeof setup>>) => {
    const run = await startJob(
      { knex, store: h.store, logger: h.logger },
      'looker-sync',
      'schedule',
      undefined,
      () => runLookerSync(h.deps),
    );
    await run.done;
    return (await h.store.getJobRun(run.jobRunId))!;
  };

  describe('a date that is known is never erased', () => {
    it('keeps a last query older than the history Looker still has', async () => {
      const h = await setup({
        activity: [
          row(1, { 'simulated.last_query_at': '2026-04-21 06:00:00' }),
        ],
        users: [lookerUser(1, { lastLoginAt: ago(95) })],
      });
      await h.run();
      expect((await h.seats())[0].idleDays).toBe(70);
      // Forty days later the query left the 90 days of history.
      h.clock.now = NOW + 40 * DAY;
      h.state.activity = [row(1)];
      h.state.users = [lookerUser(1, { lastLoginAt: undefined })];
      await h.run();
      expect((await h.seats())[0]).toMatchObject({
        lastQueryAt: '2026-04-21T06:00:00.000Z',
        lastLoginAt: ago(95),
        idleDays: 110,
      });
    });

    it.each([
      ['nobody', []],
      ['rows without an address', [{ 'simulated.last_query_at': null }]],
    ])('takes an answer for %s as a failed read', async (_n, activity) => {
      const h = await setup({ activity });
      const result = await h.run();
      expect(envOf(result).activity).toBe('not_read');
      expect((await h.seats())[0].activityReadAt).toBeUndefined();
    });

    it('reads a query count that is not a number as not read, never zero', async () => {
      const h = await setup({
        activity: [
          row(1, { 'simulated.query_count_30d': 7 }),
          row(2, { 'simulated.query_count_30d': '12' }),
          row(3, { 'simulated.query_count_30d': null }),
        ],
      });
      await h.run();
      expect((await h.seats()).map(s => s.queries30d)).toEqual([
        7,
        undefined,
        undefined,
      ]);
    });

    it('counts the queries of 30 days with a filter of 30 days, or not at all', async () => {
      const h = await setup({
        activity: [row(1, { 'simulated.query_count_30d': 7 }), row(2)],
      });
      await h.run();
      expect(h.query.mock.calls.map(c => c[0])).toEqual([
        expect.not.objectContaining({ filters: expect.anything() }),
        expect.objectContaining({
          fields: ['simulated.user_email', 'simulated.query_count_30d'],
          filters: { 'simulated.query_date': '30 days' },
        }),
      ]);
      const counts = async () => (await h.seats()).map(s => s.queries30d);
      // An account named without a count is not read; one not named made no query.
      expect(await counts()).toEqual([7, undefined, 0]);
      h.query
        .mockResolvedValueOnce([row(1)])
        .mockRejectedValueOnce(new Error('unknown field'));
      await h.run();
      expect(await counts()).toEqual([undefined, undefined, undefined]);
    });
  });

  describe('the ceiling of departures compares like with like', () => {
    const inactive = (...ns: number[]) =>
      Object.fromEntries(ns.map(n => [user(n), 'inactive' as const]));

    it('per environment: one environment emptied removes nothing, and raises an alert', async () => {
      const h = await setup({
        twoEnvs: true,
        offboardDeparted: true,
        maxRemovalShare: 0.5,
        moreSeats: 1,
        directory: inactive(1, 2, 3, 7),
      });
      const result = await twice(h);
      expect(result.error).toBe('removal_ceiling');
      expect(result.summary.offboarding).toMatchObject({
        removalsFiled: 0,
        overCeiling: expect.arrayContaining([
          { env: 'env-a', departures: 4, ceiling: 3 },
        ]),
      });
      expect(await h.store.listRequests({})).toEqual([]);
      expect(String(h.logger.error.mock.calls[0]?.[0])).toContain(
        'removal ceiling',
      );
      expect(String(h.logger.error.mock.calls[0]?.[0])).not.toContain('@');
    });

    it('in all: departures spread over environments are counted together', async () => {
      const h = await setup({
        twoEnvs: true,
        offboardDeparted: true,
        maxRemovalShare: 0.2,
        directory: inactive(1, 2, 4, 5),
      });
      const result = await twice(h);
      expect(result.summary.offboarding).toMatchObject({
        removalsFiled: 0,
        overCeiling: [{ departures: 4, ceiling: 3 }],
      });
    });

    it('removes two departures of twelve seats: a small team loses people too', async () => {
      const h = await setup({ moreSeats: 9, directory: inactive(1, 2) });
      const first = await h.run();
      expect(first.summary.offboarding).toMatchObject({ removalsFiled: 0 });
      expect(envOf(first).seats.awaitingSecondReading).toBe(2);
      expect(await h.seats()).toHaveLength(12);
      h.clock.now += 2 * 3_600_000;
      const second = await h.run();
      expect(second.summary.offboarding).toMatchObject({ removalsFiled: 2 });
      expect(await h.seats()).toHaveLength(10);
    });

    it('asks two readings in a row: an unconfirmed one in between starts again', async () => {
      const h = await setup({ moreSeats: 9, directory: inactive(1) });
      await h.run();
      const later = () => {
        h.clock.now += 2 * 3_600_000;
        return h.run();
      };
      h.directory[user(1)] = 'unknown';
      await later();
      h.directory[user(1)] = 'inactive';
      await later();
      expect(await h.seats()).toHaveLength(12);
      await later();
      expect(await h.seats()).toHaveLength(11);
    });

    it('does not count two runs close together as two readings', async () => {
      const h = await setup({ moreSeats: 9, directory: inactive(1) });
      await h.run();
      for (const minutes of [0, 1, 40]) {
        h.clock.now += minutes * 60_000;
        await h.run();
      }
      expect(await h.seats()).toHaveLength(12);
      // An hour after the first reading, not after the last run.
      h.clock.now += 20 * 60_000;
      await h.run();
      expect(await h.seats()).toHaveLength(11);
    });

    it('removes at the second reading a departure the former version had read once, undated', async () => {
      const h = await setup({ moreSeats: 9, directory: inactive(1) });
      await h.run();
      // As the version before the dates left it: read once, nothing says when.
      await knex(LOOKER_TABLES.drift)
        .where({ finding_type: 'departed_user', subject_email: user(1) })
        .update({ details_json: JSON.stringify({ inactive: true }) });
      h.clock.now += 3 * 3_600_000;
      await h.run();
      expect(await h.seats()).toHaveLength(11);
    });

    it('dates an undated reading from when it was made, not from each run', async () => {
      const h = await setup({ moreSeats: 9, directory: inactive(1) });
      await h.run();
      await knex(LOOKER_TABLES.drift)
        .where({ finding_type: 'departed_user', subject_email: user(1) })
        .update({ details_json: JSON.stringify({ inactive: true }) });
      for (const minutes of [1, 30]) {
        h.clock.now += minutes * 60_000;
        await h.run();
      }
      expect(await h.seats()).toHaveLength(12);
      h.clock.now += 40 * 60_000;
      await h.run();
      expect(await h.seats()).toHaveLength(11);
    });

    it('counts the ceiling over a day, not a run', async () => {
      const h = await setup({ moreSeats: 27 });
      const gone = (...ns: number[]) =>
        Object.assign(h.directory, inactive(...ns));
      gone(7, 8);
      await twice(h);
      expect(await h.seats()).toHaveLength(28);
      // Two more in the same day pass the three of the floor together.
      gone(9, 10);
      const result = await twice(h);
      expect(result.error).toBe('removal_ceiling');
      expect(await h.seats()).toHaveLength(28);
      // A day later they are of another day.
      h.clock.now += 25 * 3_600_000;
      const next = await h.run();
      expect(next.summary.offboarding).toMatchObject({ removalsFiled: 2 });
    });

    it('removes nobody while a large part of the directory is in error', async () => {
      const h = await setup({
        moreSeats: 9,
        directory: {
          ...inactive(1),
          [user(7)]: 'throw',
          [user(8)]: 'throw',
          [user(9)]: 'unknown',
        },
      });
      const result = await twice(h);
      expect(result.error).toBe('directory_in_error');
      expect(await h.seats()).toHaveLength(12);
    });

    it('a run that was cut removes nothing', async () => {
      const h = await setup({
        twoEnvs: true,
        offboardDeparted: true,
        maxRemovalShare: 1,
        directory: inactive(1),
      });
      const real = h.client.listUsers;
      h.client.listUsers = async () => after(400, await real());
      h.deps.deadline = Date.now() + 300;
      const result = await h.run();
      expect(result.summary.offboarding).toMatchObject({
        removalsFiled: 0,
        skipped: 'run_cut',
      });
      expect(await h.store.listRequests({})).toEqual([]);
    });
  });

  describe('no environment blocks the others', () => {
    it('shares the time: a slow environment does not take that of the next', async () => {
      const h = await setup({ twoEnvs: true });
      const real = h.client.listUsers;
      let first = true;
      h.client.listUsers = async () => {
        if (!first) return real();
        first = false;
        return after(5000, await real());
      };
      h.deps.deadline = Date.now() + 2000;
      const result = await h.run();
      expect(result.summary).toMatchObject({ notReached: [] });
      const [a, b] = result.summary.environments as any[];
      expect([a.users, a.cut, b.users, b.cut]).toEqual([
        'not_read',
        true,
        'read',
        false,
      ]);
    });

    it('starts no environment once the time is over: none counts as reached', async () => {
      const h = await setup({ twoEnvs: true });
      h.deps.deadline = Date.now() - 1;
      const listed = jest.spyOn(h.groups, 'listMembers');
      const result = await h.run();
      expect(result.summary).toMatchObject({
        environments: [],
        notReached: ['env-a', 'env-b'],
      });
      expect(listed).not.toHaveBeenCalled();
    });

    it('takes turns: the order starts with the environment reached longest ago', async () => {
      const h = await setup({ twoEnvs: true, noLookerInA: true });
      const order = async () =>
        ((await viaJob(h)).summary!.environments as any[]).map(e => e.env);
      expect(await order()).toEqual(['env-a', 'env-b']);
      // A run that reached only the first: the next one starts with the other.
      await after(20, null);
      const only = await h.store.startJobRun('looker-sync', 'schedule');
      await h.store.finishJobRun(only, 'succeeded', {
        environments: [{ env: 'env-a' }],
      });
      expect(await order()).toEqual(['env-b', 'env-a']);
    });

    it('reads its own runs, however many other jobs ran since', async () => {
      const h = await setup({ twoEnvs: true, noLookerInA: true });
      const own = await h.store.startJobRun('looker-sync', 'schedule');
      await h.store.finishJobRun(own, 'succeeded', {
        environments: [{ env: 'env-a' }],
      });
      await after(20, null);
      for (let i = 0; i < 60; i += 1) {
        await h.store.startJobRun('looker-notifications', 'schedule');
      }
      const { summary } = await viaJob(h);
      expect((summary!.environments as any[]).map(e => e.env)).toEqual([
        'env-b',
        'env-a',
      ]);
    });

    it('asks the directory for several people at a time, and never more than ten', async () => {
      const h = await setup();
      let running = 0;
      let most = 0;
      for (let n = 10; n < 60; n += 1) {
        await h.store.insertMembership({
          userEmail: `user-0${n}@example.com`,
          groupId: VIEW,
          source: 'portal',
          provisionedAt: ago(100),
          status: 'active',
        });
      }
      h.deps.activityOf = async () => {
        running += 1;
        most = Math.max(most, running);
        await after(20, null);
        running -= 1;
        return 'active';
      };
      await h.run();
      expect(most).toBeGreaterThan(1);
      expect(most).toBeLessThanOrEqual(10);
    });

    it('keeps the findings of the people the directory was not asked about', async () => {
      const h = await setup({
        offboardDeparted: false,
        directory: { [user(3)]: 'inactive' },
      });
      await h.run();
      h.deps.activityOf = () => after(5000, 'active' as const);
      h.deps.deadline = Date.now() + 300;
      const result = await h.run();
      expect(envOf(result)).toMatchObject({
        cut: true,
        seats: { notLookedUp: 3, departed: 0 },
      });
      expect(await h.findings()).toContain(`departed_user ${user(3)}`);
    });
  });

  describe('guards', () => {
    it('does not use an activity answer at its row limit', async () => {
      const h = await setup({
        activity: Array.from({ length: ACTIVITY_ROW_LIMIT }, () => row(1)),
      });
      expect(envOf(await h.run()).activity).toBe('not_read');
    });

    it('counts only people among the members of a group', async () => {
      const h = await setup();
      jest.spyOn(h.groups, 'listMembers').mockResolvedValue([
        { email: user(1), type: 'USER' },
        { email: 'nested@example.com', type: 'GROUP' },
      ] as never);
      await h.run();
      expect(await h.findings()).not.toContain(
        'unseated_group_member nested@example.com',
      );
    });

    it('does not report a member whose approved request holds a place', async () => {
      const h = await setup({ shadowMode: true });
      await h.groups.addMember(GROUP, user(5));
      await h.store.insertRequest({
        requestType: 'grant',
        requesterEmail: user(5),
        targetEmail: user(5),
        groupId: VIEW,
        status: 'approved',
        justification: 'x',
        createdAt: ago(1),
      } as never);
      await h.run();
      expect(await h.findings()).not.toContain(
        `unseated_group_member ${user(5)}`,
      );
    });

    it('keeps a departure while the directory cannot confirm the account', async () => {
      const h = await setup({
        offboardDeparted: false,
        directory: { [user(1)]: 'inactive' },
      });
      await h.run();
      h.directory[user(1)] = 'unknown';
      await h.run();
      expect(await h.findings()).toEqual(
        expect.arrayContaining([
          `departed_user ${user(1)}`,
          `unconfirmed_account ${user(1)}`,
        ]),
      );
    });

    it('forgets every sighting of a group that has no member left', async () => {
      const h = await setup();
      await h.store.recordSightings(VIEW, [user(1)], ago(1));
      await h.store.recordSightings(VIEW, [], ago(0));
      expect(
        await knex(LOOKER_TABLES.sightings).where('group_id', VIEW),
      ).toEqual([]);
    });

    it('records and reports a group of 23,000 members', async () => {
      const h = await setup();
      const many = Array.from(
        { length: 23_000 },
        (_, i) => `member-${i}@example.com`,
      );
      const seen = await h.store.recordSightings(VIEW, many, ago(20));
      expect(seen.size).toBe(23_000);
      expect(
        (await h.store.recordSightings(VIEW, many.slice(1), ago(0))).size,
      ).toBe(22_999);
      jest
        .spyOn(h.groups, 'listMembers')
        .mockResolvedValue(
          many.map(email => ({ email, type: 'USER' })) as never,
        );
      const result = await h.run();
      expect(envOf(result).findings.opened).toBeGreaterThan(22_000);
      await h.run();
      jest.spyOn(h.groups, 'listMembers').mockResolvedValue([]);
      expect(envOf(await h.run()).findings.resolved).toBeGreaterThan(22_000);
    }, 180_000);
  });
});
