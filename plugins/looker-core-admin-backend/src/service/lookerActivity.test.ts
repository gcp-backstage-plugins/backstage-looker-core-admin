import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import {
  createSimulatedCloudIdentityGroupsClient,
  type NotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { readLookerCoreAdminConfig } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { Knex } from 'knex';
import { createLookerAuditLog } from '../database/auditLog';
import { LookerStore } from '../database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from '../database/migrations';
import { AccessService, type DirectoryActivity } from './AccessService';
import {
  createRemovalRecheck,
  removalDate,
  runLookerActivity,
  withdrawStandingWarnings,
} from './lookerActivity';
import { createNoticeWriter, sendNotices } from './notices';
import { createMembershipWriter } from './membershipWriter';
import { selectForDemand } from './demand';

// The tests of the notices and removals themselves say that somebody waits for every seat; the demand has its own.
jest.mock('./demand', () => {
  const real = jest.requireActual('./demand');
  return { ...real, selectForDemand: jest.fn(real.selectForDemand) };
});
const demand = jest.mocked(selectForDemand);
const realDemand = jest.requireActual('./demand').selectForDemand;
const everybodyWaits: typeof selectForDemand = async (o, candidates) => ({
  taken: new Set(candidates.map(c => c.id)),
  waiting: new Set(Object.keys(o.config.tiers)),
  overCap: [],
});

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });
const DAY = 86_400_000;
const NOW = Date.parse('2026-06-01T06:00:00.000Z');
const GROUP = 'looker-alpha-viewers@example.com';
const ID = `env-a:${GROUP}`;
const MANAGER = 'manager@example.com';
const OTHER = 'looker-beta-viewers@example.com';
const OTHER_ID = `env-b:${OTHER}`;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const dayOf = (days: number) => ago(-days).slice(0, 10);
/** A final warning told and due: 90 days without use, date passed five days ago. */
const warned = (idle = 90) => ({
  warn2SentAt: ago(30),
  status: 'idle_warned' as const,
  warning: {
    idleSince: ago(idle),
    removalNotBefore: dayOf(-5),
    warn2Days: 45,
    reclaimDays: 60,
  },
});
const who = (n: number) => `user-${String(n).padStart(3, '0')}@example.com`;
const POLICY = {
  graceDays: 14,
  warn1Days: 30,
  warn2Days: 45,
  reclaimDays: 60,
};

interface Opts {
  enabled?: boolean;
  shadowMode?: boolean;
  writesRefused?: boolean;
  exceptions?: string[];
  reclaimNeverSignedIn?: boolean;
  maxReclaimShare?: number;
  seatCap?: number;
  tierCap?: number;
  policy?: typeof POLICY;
  secondEnv?: boolean;
  secondManager?: boolean;
  envShadow?: boolean;
  /** `inactivity.shadowMode`; the tests of real warnings and removals turn it off. */
  inactivityShadow?: boolean;
}

function config(o: Opts) {
  const r = readLookerCoreAdminConfig(
    {
      shadowMode: o.shadowMode ?? false,
      environments: [
        {
          id: 'env-a',
          name: 'Env A',
          lookerBaseUrl: 'https://looker-a.example.test',
          authentication: 'google-oauth',
          shadowMode: o.envShadow,
        },
        ...(o.secondEnv
          ? [
              {
                id: 'env-b',
                name: 'Env B',
                lookerBaseUrl: 'https://looker-b.example.test',
                authentication: 'google-oauth',
              },
            ]
          : []),
      ],
      providers: {
        cloudIdentity: { mode: 'google' },
        directory: { mode: 'gcp-core' },
      },
      inactivity: {
        enabled: o.enabled ?? true,
        shadowMode: o.inactivityShadow ?? false,
        exceptions: o.exceptions,
        reclaimNeverSignedIn: o.reclaimNeverSignedIn,
        maxReclaimShare: o.maxReclaimShare ?? 1,
      },
      tiers: {
        viewer: {
          displayName: 'Viewer',
          inactivityPolicy: o.policy ?? POLICY,
          globalSeatCap: o.tierCap,
        },
      },
      governance: {
        defaultApprovers: ['approver@example.com'],
        managedGroups: [
          {
            env: 'env-a',
            domain: 'domain-alpha',
            roleTier: 'viewer',
            groupEmail: GROUP,
            managerEmail: MANAGER,
            preApproved: true,
            seatCap: o.seatCap,
          },
          ...(o.secondEnv
            ? [
                {
                  env: 'env-b',
                  domain: 'domain-alpha',
                  roleTier: 'viewer',
                  groupEmail: OTHER,
                  preApproved: !!o.tierCap,
                  managerEmail: o.secondManager ? MANAGER : undefined,
                },
              ]
            : []),
        ],
      },
    },
    { production: false },
  );
  if (!r.configured || !r.config) throw new Error(JSON.stringify(r));
  return r.config;
}

describe.each(databases.eachSupportedId())(
  'looker-activity on %p',
  databaseId => {
    let knex: Knex;
    beforeAll(async () => {
      knex = await databases.init(databaseId);
      await migrateLatest(knex);
    });

    beforeEach(() => demand.mockImplementation(everybodyWaits));

    async function setup(o: Opts = {}) {
      for (const t of [
        LOOKER_TABLES.outbox,
        LOOKER_TABLES.memberships,
        LOOKER_TABLES.requests,
        LOOKER_TABLES.groups,
        LOOKER_TABLES.audit,
      ]) {
        await knex(t).del();
      }
      const cfg = config(o);
      const store = new LookerStore(knex);
      await store.syncManagedGroups(cfg.governance.managedGroups);
      const groups = createSimulatedCloudIdentityGroupsClient({
        [GROUP]: [],
        [OTHER]: [],
      });
      const audit = createLookerAuditLog(knex);
      /** What Looker would answer now; a test changes it to say somebody came back. */
      const looker: Record<
        string,
        { login: string | null; query?: string } | undefined
      > = {};
      const hooks: {
        listUsers?: () => Promise<void>;
        down?: boolean;
      } = {};
      const lookerFor = () => ({
        listUsers: async () => {
          await hooks.listUsers?.();
          if (hooks.down) throw new Error('down');
          return Object.entries(looker).flatMap(([email, seen]) =>
            seen
              ? [
                  {
                    id: email,
                    email,
                    isDisabled: false,
                    isServiceAccount: false,
                    roleIds: [],
                    groupIds: [],
                    ...(seen.login ? { lastLoginAt: seen.login } : {}),
                  },
                ]
              : [],
          );
        },
        runSystemActivityQuery: async () => {
          const { fields } = cfg.activityQuery;
          return Object.entries(looker).map(([email, seen]) => ({
            [fields.email]: email,
            [fields.lastLoginAt]: seen?.login ?? null,
            [fields.lastQueryAt]: seen?.query ?? null,
          }));
        },
        listRoles: async () => [],
        listRoleGroupIds: async () => [],
        listGroups: async () => [],
      });
      const logger = mockServices.logger.mock();
      const live: { opts: Opts } = { opts: {} };
      let clock = NOW;
      const now = () => new Date(clock);
      const accounts: Record<string, DirectoryActivity | 'throw'> = {};
      const activityOf = async (email: string): Promise<DirectoryActivity> => {
        const a = accounts[email] ?? 'active';
        if (a === 'throw') throw new Error(`down for ${email}`);
        return a;
      };
      const service = new AccessService({
        store,
        // As the plugin wires it, with the configuration as it is at the retry.
        stillUnused: r =>
          createRemovalRecheck({
            store,
            config: config({ ...o, ...live.opts }),
            lookerFor,
            logger,
            now,
          })(r),
        config: cfg,
        logger,
        now,
        activityOf,
        notify: createNoticeWriter(cfg, now),
        writer: createMembershipWriter({
          groupsClient: groups,
          audit,
          logger,
          shadowModeFor: () => cfg.shadowMode,
          getGroup: id => store.getGroup(id),
        }),
      });
      const send = jest.fn<
        ReturnType<NotificationProvider['send']>,
        Parameters<NotificationProvider['send']>
      >(async () => ({ status: 'sent', provider: 'test' }));
      const seat = async (
        n: number,
        idle: number | undefined,
        extra: Record<string, unknown> = {},
      ) => {
        const groupId = (extra.groupId as string) ?? ID;
        await groups.addMember(groupId === ID ? GROUP : OTHER, who(n));
        looker[who(n)] = { login: idle === undefined ? null : ago(idle) };
        return store.insertMembership({
          userEmail: who(n),
          groupId,
          source: 'portal',
          provisionedAt: ago(200),
          ...(idle === undefined ? {} : { lastLoginAt: ago(idle) }),
          activityReadAt: ago(0),
          status: 'active',
          ...extra,
        });
      };
      /** `changed`: the configuration as it is at this run. */
      const run = (changed: Opts = {}, deadline?: number) =>
        runLookerActivity({
          store,
          service,
          config: config({ ...o, ...changed }),
          activityOf,
          lookerFor,
          audit,
          deadline,
          notifications: { id: 'test', send },
          writesRefused: o.writesRefused,
          link: 'https://backstage.example.com/looker-core',
          logger,
          now,
        });
      /** What the sync does before its retries. */
      const withdraw = (changed: Opts = {}) =>
        withdrawStandingWarnings({
          store,
          config: config({ ...o, ...changed }),
          writesRefused: o.writesRefused,
          now,
        });
      /** A new day, the activity read again that morning. */
      const later = async (days: number) => {
        clock += days * DAY;
        await knex(LOOKER_TABLES.memberships).update({
          activity_read_at: new Date(clock).toISOString(),
        });
      };
      const members = async () =>
        (await groups.listMembers(GROUP)).map(m => m.email).sort();
      const mails = () =>
        send.mock.calls.map(([m]) => `${m.to.join()} ${m.subject}`);
      /** Time passing inside a run. */
      const tick = (ms: number) => {
        clock += ms;
      };
      /** The pass of the requests' own e-mails. */
      const outbox = () =>
        sendNotices({
          store,
          config: cfg,
          logger,
          now,
          provider: { id: 'test', send },
        });
      return {
        withdraw,
        lookerFor,
        live,
        outbox,
        store,
        service,
        seat,
        run,
        tick,
        later,
        members,
        mails,
        send,
        looker,
        hooks,
        audit,
        groups,
        logger,
        accounts,
      };
    }

    describe('the summaries of the managers (#115)', () => {
      const toManager = (h: Awaited<ReturnType<typeof setup>>) =>
        h.send.mock.calls.map(([m]) => m).filter(m => m.to[0] === MANAGER);

      it('leave as one when a job stopped midway, once the first line is due', async () => {
        const h = await setup();
        for (const n of [1, 2, 3]) await h.seat(n, 50);
        const inside = h.store.transaction.bind(h.store);
        jest.spyOn(h.store, 'transaction').mockImplementation(async work => {
          const done = await inside(work);
          h.tick(60_000);
          return done;
        });
        const release = h.store.releaseNotices.bind(h.store);
        jest
          .spyOn(h.store, 'releaseNotices')
          .mockImplementation(async (event, at) => {
            if (event === 'warningFinalTeam') throw new Error('stopped');
            await release(event, at);
          });
        await expect(h.run()).rejects.toThrow('stopped');
        // The hold of the first line has run out, not that of the last.
        h.tick(28 * 60_000 + 1);
        await h.outbox();
        await h.outbox();
        expect(toManager(h).map(m => m.subject)).toEqual([
          expect.stringMatching(/^3 Looker seats of your team may be removed/),
        ]);
      });

      it('say nothing of a seat given up and granted anew since', async () => {
        const h = await setup();
        await h.seat(1, 50);
        await h.run();
        const [old] = await h.store.listSeats({});
        await h.store.updateMembership(old.id, { status: 'reclaimed' });
        await h.seat(1, 50, { warn2SentAt: ago(0), warning: old.warning });
        await h.outbox();
        expect(toManager(h)).toEqual([]);
      });

      it('are not sent to who is warned about their own seat', async () => {
        const h = await setup();
        await h.seat(1, 50, { userEmail: MANAGER });
        h.looker[MANAGER] = { login: ago(50) };
        await h.run();
        expect(
          await knex(LOOKER_TABLES.outbox).where({ event: 'warningFinalTeam' }),
        ).toEqual([]);
      });

      it('leave out the environment that is in shadow mode by then, and no other', async () => {
        const h = await setup({ secondEnv: true, secondManager: true });
        await h.seat(1, 50);
        await h.seat(2, 50, { groupId: OTHER_ID });
        await h.run();
        await sendNotices({
          store: h.store,
          config: config({ secondEnv: true, envShadow: true }),
          logger: h.logger,
          now: () => new Date(NOW),
          provider: { id: 'test', send: h.send },
        });
        const [mail] = toManager(h);
        expect(mail.text).toContain(who(2));
        expect(mail.text).not.toContain(who(1));
      });

      it('send who cannot open the export to the administrator', async () => {
        const h = await setup();
        for (let n = 1; n <= 201; n += 1) await h.seat(n, 50);
        await h.run();
        await h.outbox();
        expect(toManager(h)[0].text).toContain(
          'and 1 more (ask your administrator).',
        );
      });

      it('are kept beside the last run that ran, not a skipped one', async () => {
        const h = await setup();
        await knex(LOOKER_TABLES.jobRuns).del();
        const start = async (
          outcome: 'succeeded' | 'skipped',
          days: number,
        ) => {
          const id = await h.store.startJobRun('looker-activity', 'schedule');
          await h.store.finishJobRun(id, outcome, {});
          await knex(LOOKER_TABLES.jobRuns)
            .where({ id })
            .update({ started_at: new Date(Date.now() - days * DAY) });
          return id;
        };
        const ran = await start('succeeded', 200);
        await start('skipped', 100);
        await h.store.purgeJobRuns(new Date(Date.now() - 90 * DAY));
        expect((await h.store.listJobRuns()).map(r => r.id)).toEqual([ran]);
      });
    });

    describe('takes a seat back only for who waits (#21)', () => {
      beforeEach(() => demand.mockImplementation(realDemand));

      type Harness = Awaited<ReturnType<typeof setup>>;
      /** Somebody asks for a seat of the group. */
      const asks = (h: Harness, n: number, groupId = ID) =>
        h.service.createRequest(who(n), {
          requestType: 'grant',
          groupId,
          justification: 'Dashboards',
        });
      const warnedSeats = async (h: Harness) =>
        (await h.store.listSeats({}))
          .filter(s => s.warn1SentAt || s.warn2SentAt)
          .map(s => s.userEmail)
          .sort();
      const gaveUp = (id: string) =>
        knex(LOOKER_TABLES.requests).where({ id }).update({
          status: 'rejected',
        });

      it.each([
        ['there is no cap', {}, 0],
        ['the cap is not reached', { seatCap: 5 }, 2],
        ['the cap is reached and nobody waits', { seatCap: 2 }, 0],
      ])('warns and removes nobody while %s', async (_, o, asking) => {
        const h = await setup(o);
        for (const n of [1, 2]) await h.seat(n, 120);
        for (let n = 0; n < asking; n += 1) await asks(h, 900 + n);
        for (let run = 0; run < 3; run += 1) {
          expect((await h.run()).summary).toMatchObject({
            warned1: 0,
            warned2: 0,
            removed: 0,
          });
          await h.later(30);
        }
      });

      it('warns as many as wait, the longest idle first, and serves them', async () => {
        const h = await setup({ seatCap: 4 });
        await h.seat(1, 70);
        await h.seat(2, 120);
        await h.seat(3, 90);
        await h.seat(4, 1);
        await asks(h, 901);
        await asks(h, 902);
        expect((await h.run()).summary).toMatchObject({ warned2: 2 });
        expect(await warnedSeats(h)).toEqual([who(2), who(3)]);
        // A longer idle account found later does not take the place of who was told.
        await h.later(1);
        expect((await h.run()).summary).toMatchObject({ warned2: 0 });
        await h.later(14);
        expect((await h.run()).summary).toMatchObject({ removed: 2 });
        expect(await h.members()).toEqual(
          [who(1), who(4), who(901), who(902)].sort(),
        );
        await h.later(30);
        expect((await h.run()).summary).toMatchObject({
          warned2: 0,
          removed: 0,
        });
      });

      it('takes the warnings back, and says so, when nobody waits any more', async () => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        const asked = await asks(h, 901);
        await h.run();
        const told = (await h.store.getSeat(ID, who(1)))!.warning!;
        await gaveUp(asked.id);
        await h.later(20);
        h.send.mockClear();
        expect((await h.run()).summary).toMatchObject({
          warningsCancelled: 1,
          removed: 0,
        });
        await h.outbox();
        expect(h.mails().filter(m => m.includes('no longer planned'))).toEqual(
          expect.arrayContaining([
            `${who(1)} Your Looker access is no longer planned for removal`,
            `${MANAGER} A Looker seat of your team is no longer planned for removal`,
          ]),
        );
        expect(await warnedSeats(h)).toEqual([]);
        // Waiting again: a new notice, never a date sooner than the one told.
        await asks(h, 902);
        expect((await h.run()).summary).toMatchObject({
          warned2: 1,
          removed: 0,
        });
        const again = (await h.store.getSeat(ID, who(1)))!.warning!;
        expect(again.removalNotBefore > told.removalNotBefore).toBe(true);
      });

      it('takes back one warning of two when a seat is freed otherwise', async () => {
        const h = await setup({ seatCap: 3 });
        await h.seat(1, 90);
        await h.seat(2, 120);
        await h.seat(3, 1);
        await asks(h, 901);
        await asks(h, 902);
        await h.run();
        await h.service.createRequest(
          who(3),
          { requestType: 'revoke', groupId: ID, justification: 'Leaving' },
          { isAdmin: false },
        );
        await h.later(1);
        expect((await h.run()).summary).toMatchObject({
          warningsCancelled: 1,
        });
        expect(await warnedSeats(h)).toEqual([who(2)]);
      });

      it('names, in its shadow mode, who is idle and nobody waits for, apart from who it would warn', async () => {
        const h = await setup({ seatCap: 2, inactivityShadow: true });
        await h.seat(1, 120);
        await h.seat(2, 90);
        await asks(h, 901);
        const { summary } = await h.run();
        expect(summary).toMatchObject({
          wouldWarn: 1,
          would: [expect.objectContaining({ account: who(1) })],
          idle: [expect.objectContaining({ account: who(2) })],
        });
      });

      it('counts a seat never used from the day it was given', async () => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, undefined, { provisionedAt: ago(100) });
        await h.seat(2, 1);
        await asks(h, 901);
        expect((await h.run()).summary).toMatchObject({ warned2: 1 });
        expect(await warnedSeats(h)).toEqual([who(1)]);
      });

      it('takes a seat of the tier when the tier cap is what blocks', async () => {
        const h = await setup({ secondEnv: true, tierCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        await asks(h, 901, OTHER_ID);
        expect((await h.run()).summary).toMatchObject({ warned2: 1 });
        expect(await warnedSeats(h)).toEqual([who(1)]);
      });

      it('passes over an account that holds its removal back, and keeps its warning', async () => {
        const h = await setup({ seatCap: 3 });
        await h.seat(1, 120);
        await h.seat(2, 90);
        await h.seat(3, 1);
        await asks(h, 901);
        await h.run();
        h.accounts[who(1)] = 'unknown';
        await h.later(15);
        expect((await h.run()).summary).toMatchObject({ unconfirmed: 1 });
        await h.later(1);
        expect((await h.run()).summary).toMatchObject({
          warned2: 1,
          unconfirmed: 1,
        });
        expect(await warnedSeats(h)).toEqual([who(1), who(2)]);
        await h.later(15);
        expect((await h.run()).summary).toMatchObject({ removed: 1 });
        // Nobody waits now: the one held back is told too.
        await h.later(1);
        await h.run();
        expect(await warnedSeats(h)).toEqual([]);
      });

      it('warns nobody else in the place of a warned seat it could not read lately', async () => {
        const h = await setup({ seatCap: 3 });
        await h.seat(1, 120);
        await h.seat(2, 90);
        await h.seat(3, 1);
        await asks(h, 901);
        await h.run();
        await h.later(1);
        await knex(LOOKER_TABLES.memberships)
          .where({ user_email: who(1) })
          .update({ activity_read_at: ago(2) });
        expect((await h.run()).summary).toMatchObject({
          warned2: 0,
          warningsCancelled: 0,
        });
      });

      it('removes nobody for a request gone since the run began', async () => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        const asked = await asks(h, 901);
        await h.run();
        await h.later(15);
        h.hooks.listUsers = async () => {
          await gaveUp(asked.id);
        };
        expect((await h.run()).summary).toMatchObject({ removed: 0 });
        expect(await h.members()).toEqual([who(1), who(2)]);
      });

      it.each([
        ['has no address that can be reached', 'unreachable'],
        ['could not be written to', 'failed'],
      ])('gives the turn to the next when the first %s', async (_, how) => {
        const h = await setup({ seatCap: 3 });
        await h.seat(1, 120);
        await h.seat(2, 90);
        await h.seat(3, 1);
        await asks(h, 901);
        const answered =
          how === 'failed'
            ? { status: 'failed' as const, provider: 'test' }
            : {
                status: 'skipped' as const,
                provider: 'test',
                reason: 'no-recipient' as const,
              };
        h.send.mockImplementation(async message =>
          message.to[0] === who(1)
            ? answered
            : { status: 'sent', provider: 'test' },
        );
        const { summary } = await h.run();
        expect(summary).toMatchObject({
          warned2: 1,
          notDelivered: 1,
          notTakeable: [{ account: who(1), group: ID, reason: 'not_reached' }],
        });
        expect(await warnedSeats(h)).toEqual([who(2)]);
      });

      it('gives the turn to the next when the directory does not confirm the first', async () => {
        const h = await setup({ seatCap: 3 });
        await h.seat(1, 120);
        await h.seat(2, 90);
        await h.seat(3, 1);
        await asks(h, 901);
        h.accounts[who(1)] = 'unknown';
        expect((await h.run()).summary).toMatchObject({
          warned2: 1,
          notTakeable: [expect.objectContaining({ reason: 'unconfirmed' })],
        });
        expect(await warnedSeats(h)).toEqual([who(2)]);
      });

      it('gives the turn to the next when the warned seat has not been read for more than a week', async () => {
        const h = await setup({ seatCap: 3 });
        await h.seat(1, 120);
        await h.seat(2, 90);
        await h.seat(3, 1);
        await asks(h, 901);
        await h.run();
        await h.later(1);
        await knex(LOOKER_TABLES.memberships)
          .where({ user_email: who(1) })
          .update({ activity_read_at: ago(10) });
        expect((await h.run()).summary).toMatchObject({
          warned2: 1,
          notTakeable: [expect.objectContaining({ reason: 'not_read' })],
        });
        expect(await warnedSeats(h)).toEqual([who(1), who(2)]);
      });

      it('gives the turn to a seat of an environment that writes, not of one in shadow mode', async () => {
        const h = await setup({
          secondEnv: true,
          tierCap: 3,
          envShadow: true,
        });
        await h.seat(1, 120);
        await h.seat(2, 1);
        await h.seat(3, 90, { groupId: OTHER_ID });
        await asks(h, 901, OTHER_ID);
        expect((await h.run()).summary).toMatchObject({
          warned2: 1,
          wouldWarn: 0,
        });
        expect(await warnedSeats(h)).toEqual([who(3)]);
      });

      it('takes nobody’s seat while the cap is below the seats held, and says so', async () => {
        const h = await setup({ seatCap: 2 });
        for (const n of [1, 2, 3, 4]) await h.seat(n, 120);
        await asks(h, 901);
        const { summary } = await h.run();
        expect(summary).toMatchObject({
          warned2: 0,
          overCap: [{ tier: 'viewer', group: ID }],
        });
        expect(await warnedSeats(h)).toEqual([]);
      });

      it.each([
        ['whose account is no longer active', 'inactive' as const, 0],
        ['whose account is active', 'active' as const, 1],
      ])('counts a waiting request %s', async (_, activity, warned2) => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        await asks(h, 901);
        h.accounts[who(901)] = activity;
        expect((await h.run()).summary).toMatchObject({ warned2 });
      });

      it.each([
        ['a removal filed lately frees its seat', 1, 0],
        ['a removal filed long ago and not written is not counted on', 30, 1],
      ])('counts that %s', async (_, days, warned2) => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        await asks(h, 901);
        await h.store.insertRequest({
          requestType: 'revoke',
          requesterEmail: who(2),
          targetEmail: who(2),
          groupId: ID,
          justification: 'Leaving',
          status: 'approved',
          createdAt: ago(days),
        });
        expect((await h.run()).summary).toMatchObject({ warned2 });
      });

      it('counts no seat as freed by a removal whose seat is already gone', async () => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        await asks(h, 901);
        await h.store.insertRequest({
          requestType: 'revoke',
          requesterEmail: who(9),
          targetEmail: who(9),
          groupId: ID,
          justification: 'Leaving',
          status: 'approved',
          createdAt: ago(1),
        });
        expect((await h.run()).summary).toMatchObject({ warned2: 1 });
      });

      it('looks at the need again after reading Looker for a removal being retried', async () => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        const asked = await asks(h, 901);
        await h.run();
        await h.later(15);
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new GcpCoreError('UPSTREAM_ERROR', 'down'));
        await h.run();
        await h.later(1);
        // The request goes while Looker is being read.
        h.hooks.listUsers = async () => {
          await gaveUp(asked.id);
        };
        await h.service.retryApproved();
        expect(await h.members()).toEqual([who(1), who(2)]);
      });

      it('writes a removal being retried while somebody still waits', async () => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        await asks(h, 901);
        await h.run();
        await h.later(15);
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new GcpCoreError('UPSTREAM_ERROR', 'down'));
        await h.run();
        await h.later(1);
        await h.service.retryApproved();
        expect(await h.members()).toEqual([who(2), who(901)]);
      });

      it('keeps who is warned already before a longer idle account', async () => {
        const h = await setup({ seatCap: 3 });
        await h.seat(1, 50);
        await h.seat(2, 1);
        await h.seat(3, 1);
        await asks(h, 901);
        await h.run();
        expect(await warnedSeats(h)).toEqual([who(1)]);
        await knex(LOOKER_TABLES.memberships)
          .where({ user_email: who(2) })
          .update({ last_login_at: ago(150) });
        h.looker[who(2)] = { login: ago(150) };
        await h.later(1);
        expect((await h.run()).summary).toMatchObject({
          warned2: 0,
          warningsCancelled: 0,
        });
        expect(await warnedSeats(h)).toEqual([who(1)]);
      });

      it('keeps the date told to who it stopped needing, when the delays are shortened since', async () => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 35);
        await h.seat(2, 1);
        const asked = await asks(h, 901);
        await h.run();
        const told = (await h.store.getSeat(ID, who(1)))!.warning!;
        await gaveUp(asked.id);
        await h.run();
        await asks(h, 902);
        await h.run({
          policy: {
            graceDays: 14,
            warn1Days: 30,
            warn2Days: 33,
            reclaimDays: 40,
          },
        });
        expect((await h.store.getSeat(ID, who(1)))!.warning).toMatchObject({
          removalNotBefore: told.removalNotBefore,
        });
      });

      it('gives up a removal being retried once nobody waits', async () => {
        const h = await setup({ seatCap: 2 });
        await h.seat(1, 120);
        await h.seat(2, 1);
        const asked = await asks(h, 901);
        await h.run();
        await h.later(15);
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new GcpCoreError('UPSTREAM_ERROR', 'down'));
        expect((await h.run()).summary).toMatchObject({ removalPending: 1 });
        await gaveUp(asked.id);
        await h.later(1);
        await h.service.retryApproved();
        expect(await h.members()).toEqual([who(1), who(2)]);
        const [removal] = await h.store
          .listRequests({
            statuses: ['rejected'],
          })
          .then(all => all.filter(r => r.requestType === 'revoke'));
        expect(removal.decisionReason).toBe('NOT_NEEDED');
      });

      it('holds on random days: never more removals than requests, nobody kept warned without one', async () => {
        let seed = 11;
        const rand = (n: number) => {
          seed = (seed * 48271) % 2147483647;
          return seed % n;
        };
        const wrong: string[] = [];
        for (let story = 0; story < 30; story += 1) {
          const seatCap = rand(5);
          const exceptions = rand(3) === 0 ? [who(1)] : [];
          const h = await setup({ seatCap: seatCap || undefined, exceptions });
          const held = seatCap || 4;
          for (let n = 1; n <= held; n += 1) await h.seat(n, rand(130));
          let asked = 900;
          for (let step = 0; step < 6; step += 1) {
            if (rand(2)) await asks(h, (asked += 1));
            const queued = await h.store.listRequests({
              statuses: ['queued'],
            });
            if (queued.length && rand(4) === 0) await gaveUp(queued[0].id);
            await h.later(1 + rand(20));
            const waiting = (
              await h.store.listRequests({ statuses: ['queued'] })
            ).length;
            const before = await h.store.listSeats({});
            const settings = [
              {},
              {},
              {},
              {},
              { inactivityShadow: true },
              { enabled: false },
              { reclaimNeverSignedIn: false },
              { exceptions: [who(2)] },
            ][rand(8)];
            if (rand(6) === 0) {
              jest
                .spyOn(h.groups, 'removeMember')
                .mockRejectedValueOnce(
                  new GcpCoreError('UPSTREAM_ERROR', 'down'),
                );
            }
            if (rand(8) === 0) h.accounts[who(1 + rand(held))] = 'unknown';
            const { summary } = await h.run(settings);
            const after = await h.store.listSeats({});
            const at = `story ${story} step ${step}`;
            if ((summary.removed as number) > waiting) wrong.push(`${at} more`);
            const marked = after.filter(s => s.warn1SentAt || s.warn2SentAt);
            const stillWaiting = (
              await h.store.listRequests({ statuses: ['queued'] })
            ).length;
            const quiet =
              settings.inactivityShadow || settings.enabled === false;
            if (quiet && (summary.removed ?? 0) !== 0) {
              wrong.push(`${at} removed while quiet`);
            }
            // A seat whose removal is filed and not yet written is judged again when it is written.
            const filed = new Set(
              (await h.store.listRequests({ statuses: ['approved'] }))
                .filter(r => r.requestType === 'revoke')
                .map(r => r.targetEmail),
            );
            const holding = marked.filter(
              s => !s.warning?.blocked && !filed.has(s.userEmail),
            );
            // Off, the job does nothing: taking the warnings back is then the sync's.
            if (
              settings.enabled !== false &&
              holding.length > stillWaiting + (summary.removed as number)
            ) {
              wrong.push(`${at} warned without need`);
            }
            for (const s of before) {
              const gone = !after.some(a => a.id === s.id);
              if (gone && !(s.warn2SentAt && s.warning)) {
                wrong.push(`${at} removed unwarned`);
              }
            }
          }
        }
        expect(wrong).toEqual([]);
      }, 120_000);
    });

    it('warns with the exact date, then finally, then removes and serves the waiting list', async () => {
      const h = await setup({ seatCap: 1 });
      await h.seat(1, 35);
      await h.service.createRequest(who(2), {
        requestType: 'grant',
        groupId: ID,
        justification: 'Dashboards',
      });
      expect((await h.run()).summary).toMatchObject({ warned1: 1, removed: 0 });
      // 60 idle days from the last sign-in: 25 days from now.
      expect(h.mails()).toEqual([
        `${who(1)} Your Looker access may be removed on or after 2026-06-26`,
      ]);
      expect(h.send.mock.calls[0][0].text).toContain('before 2026-06-26');
      await h.later(1);
      expect((await h.run()).summary).toMatchObject({ warned1: 0, warned2: 0 });
      await h.later(9);
      expect((await h.run()).summary).toMatchObject({ warned2: 1, removed: 0 });
      await h.outbox();
      // The one waiting for a seat has their own e-mail.
      expect(
        h
          .mails()
          .slice(1)
          .filter(m => !m.startsWith(who(2))),
      ).toEqual([
        `${who(1)} Your Looker access may be removed on or after 2026-06-26`,
        `${MANAGER} A Looker seat of your team may be removed on or after 2026-06-26`,
      ]);
      await h.later(14);
      expect((await h.run()).summary).toMatchObject({ removed: 0 });
      await h.later(1);
      h.send.mockClear();
      expect((await h.run()).summary).toMatchObject({ removed: 1 });
      expect(await h.members()).toEqual([who(2)]);
      await h.outbox();
      await h.outbox();
      // One e-mail to the person removed; the waiting one is told of the seat by their own.
      expect(h.mails().filter(m => m.startsWith(who(1)))).toEqual([
        `${who(1)} Looker access removed`,
      ]);
      expect(h.mails().filter(m => m.startsWith(MANAGER))).toEqual([
        `${MANAGER} A Looker seat of your team was removed`,
      ]);
    });

    it('gives the whole delay after a final warning sent late', async () => {
      const h = await setup();
      await h.seat(1, 120);
      expect((await h.run()).summary).toMatchObject({ warned2: 1, removed: 0 });
      expect(h.mails()[0]).toContain('on or after 2026-06-16');
      await h.later(14);
      expect((await h.run()).summary).toMatchObject({ removed: 0 });
      await h.later(1);
      expect((await h.run()).summary).toMatchObject({ removed: 1 });
    });

    it('forgets the warnings of who came back', async () => {
      const h = await setup();
      const seat = await h.seat(1, 50);
      await h.run();
      await h.later(5);
      await h.store.updateMembership(seat.id, {
        lastQueryAt: new Date(NOW + 2 * DAY).toISOString(),
      });
      expect((await h.run()).summary).toMatchObject({ warningsCancelled: 1 });
      const [after] = await h.store.listSeats({});
      expect([after.status, after.warn2SentAt]).toEqual(['active', undefined]);
      await h.later(20);
      expect((await h.run()).summary).toMatchObject({ removed: 0 });
    });

    it('never acts on an activity that was not read, or is old', async () => {
      const h = await setup();
      await h.seat(1, 90, { ...warned(), activityReadAt: undefined });
      await h.seat(2, 90, { ...warned(), activityReadAt: ago(3) });
      expect((await h.run()).summary).toMatchObject({
        notRead: 2,
        removed: 0,
        warned2: 0,
      });
      expect(h.send).not.toHaveBeenCalled();
    });

    it('records no warning that was not delivered, so nobody is removed unwarned', async () => {
      const h = await setup();
      await h.seat(1, 90);
      h.send.mockResolvedValueOnce({ status: 'skipped', provider: 'log' });
      expect((await h.run()).summary).toMatchObject({ notDelivered: 1 });
      h.send.mockRejectedValueOnce(new Error(who(1)));
      expect((await h.run()).summary).toMatchObject({ notDelivered: 1 });
      expect((await h.store.listSeats({}))[0].warn2SentAt).toBeUndefined();
      expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain('@');
    });

    it('leaves alone exceptions, seats in grace and, when told to, who was never seen', async () => {
      const h = await setup({
        exceptions: [who(1).toUpperCase()],
        reclaimNeverSignedIn: false,
      });
      await h.seat(1, 90);
      await h.seat(2, undefined);
      await h.seat(3, undefined, { provisionedAt: ago(5) });
      expect((await h.run()).summary).toMatchObject({
        exceptions: 1,
        neverSeen: 2,
        warned2: 0,
      });
      expect(h.send).not.toHaveBeenCalled();
    });

    it('warns who was never seen only when asked to, from the day the seat was given', async () => {
      const h = await setup({ reclaimNeverSignedIn: true });
      await h.seat(2, undefined);
      await h.seat(3, undefined, { provisionedAt: ago(5) });
      expect((await h.run()).summary).toMatchObject({ warned2: 1 });
    });

    it.each(['unknown', 'inactive', 'throw'] as const)(
      'removes nobody the directory answers %s for',
      async answer => {
        const h = await setup();
        await h.seat(1, 90, warned());
        h.accounts[who(1)] = answer;
        expect((await h.run()).summary).toMatchObject({
          unconfirmed: 1,
          removed: 0,
        });
        expect(await h.members()).toEqual([who(1)]);
      },
    );

    it('removes at most the ceiling each run, the longest idle first, and tells the others their new date', async () => {
      const h = await setup({ maxReclaimShare: 0.25 });
      await h.seat(1, 80, warned(80));
      await h.seat(2, 100, warned(100));
      await h.seat(3, 90, warned(90));
      await h.seat(4, 2);
      const first = await h.run();
      expect(first.error).toBe('removal_ceiling');
      expect(first.summary).toMatchObject({
        removed: 1,
        deferred: 2,
        overCeiling: [{ env: 'env-a', deferred: 2, ceiling: 1 }],
      });
      expect(await h.members()).toEqual([who(1), who(3), who(4)]);
      expect(h.mails().filter(m => m.includes('on or after'))).toEqual([
        `${who(3)} Your Looker access may be removed on or after 2026-06-02`,
        `${who(1)} Your Looker access may be removed on or after 2026-06-03`,
      ]);
      expect(h.logger.error).toHaveBeenCalled();
      await h.later(1);
      // A quarter of three seats is none: at least one still goes.
      expect((await h.run()).summary).toMatchObject({ removed: 1 });
      expect(await h.members()).toEqual([who(1), who(4)]);
      await h.later(1);
      expect((await h.run()).summary).toMatchObject({ removed: 1 });
      expect(await h.members()).toEqual([who(4)]);
    });

    it('keeps under the ceiling of each environment', async () => {
      const h = await setup({ secondEnv: true, maxReclaimShare: 0.34 });
      for (const n of [1, 2]) await h.seat(n, 90, warned());
      await h.seat(3, 2);
      await h.seat(4, 90, { ...warned(), groupId: OTHER_ID });
      for (const n of [5, 6, 7, 8, 9]) {
        await h.seat(n, 2, { groupId: OTHER_ID });
      }
      // Env A: 3 seats, 1 may go. Env B: 6 seats, 2. In all: 9 seats, 3.
      expect((await h.run()).summary).toMatchObject({
        removed: 2,
        deferred: 1,
      });
    });

    it('keeps under the ceiling of all seats', async () => {
      const h = await setup({ secondEnv: true, maxReclaimShare: 0.34 });
      await h.seat(1, 90, warned());
      await h.seat(2, 90, { ...warned(), groupId: OTHER_ID });
      // Each environment may remove one, and so may both together.
      expect((await h.run()).summary).toMatchObject({
        removed: 1,
        deferred: 1,
      });
    });

    it.each([{ shadowMode: true }, { writesRefused: true }])(
      'only says what it would do with %o',
      async o => {
        const h = await setup(o);
        await h.seat(1, 35);
        await h.seat(2, 90, warned());
        expect((await h.run()).summary).toMatchObject({
          wouldWarn: 1,
          wouldRemove: 1,
          warned1: 0,
          removed: 0,
        });
        expect(h.send).not.toHaveBeenCalled();
        expect(await h.members()).toHaveLength(2);
      },
    );

    it('does not file a removal twice while its write is waiting', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.store.insertRequest({
        requestType: 'revoke',
        requesterEmail: 'system:looker-activity',
        targetEmail: who(1),
        groupId: ID,
        justification: 'x',
        status: 'approved',
        createdAt: ago(1),
      });
      expect((await h.run()).summary).toMatchObject({
        removalPending: 1,
        removed: 0,
      });
      expect(await h.store.listRequests({})).toHaveLength(1);
    });

    it('does nothing when it is off', async () => {
      const h = await setup({ enabled: false });
      await h.seat(1, 90);
      expect((await h.run()).summary).toMatchObject({ enabled: false });
      expect(h.send).not.toHaveBeenCalled();
    });

    it('tells a date no sooner than the delay after the final warning', () => {
      const seat = { provisionedAt: ago(100), lastLoginAt: ago(31) };
      expect(removalDate(seat, POLICY, 'warn1', NOW)).toBe('2026-06-30');
      expect(removalDate(seat, POLICY, 'warn2', NOW)).toBe('2026-06-30');
      expect(
        removalDate({ provisionedAt: ago(200) }, POLICY, 'warn1', NOW),
      ).toBe('2026-06-16');
    });

    it('keeps the access of who used Looker after the last read', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      h.looker[who(1)] = { login: ago(0) };
      expect((await h.run()).summary).toMatchObject({
        removed: 0,
        warningsCancelled: 1,
      });
      expect(await h.members()).toEqual([who(1)]);
    });

    it('counts a query as a use too, and tells how long one takes to be seen', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      h.looker[who(1)] = { login: ago(90), query: ago(1) };
      expect((await h.run()).summary).toMatchObject({ removed: 0 });
      await h.seat(2, 35);
      await h.run();
      expect(h.send.mock.calls[0][0].text).toContain(
        'Looker can take up to 12 hours to report it: do it at least one day before.',
      );
    });

    it.each(['down', 'unnamed'] as const)(
      'removes nobody when Looker cannot be read right before (%s)',
      async how => {
        const h = await setup();
        await h.seat(1, 90, warned());
        await h.seat(2, 2);
        if (how === 'down') h.hooks.down = true;
        else delete h.looker[who(1)];
        expect((await h.run()).summary).toMatchObject({
          unreadBeforeRemoval: 1,
          removed: 0,
        });
        expect(await h.members()).toContain(who(1));
      },
    );

    it('never removes before the date it told, whatever the settings become', async () => {
      const h = await setup();
      await h.seat(1, 50);
      await h.run();
      expect(h.mails()[0]).toContain('on or after 2026-06-16');
      const shorter = {
        policy: {
          graceDays: 0,
          warn1Days: 1,
          warn2Days: 2,
          reclaimDays: 3,
        },
      };
      await h.later(14);
      expect((await h.run(shorter)).summary).toMatchObject({ removed: 0 });
      await h.later(1);
      expect((await h.run(shorter)).summary).toMatchObject({ removed: 1 });
    });

    it('waits for the date told, when everything else has run', async () => {
      const h = await setup();
      const w = warned();
      await h.seat(1, 90, {
        ...w,
        warning: { ...w.warning, removalNotBefore: dayOf(1) },
      });
      expect((await h.run()).summary).toMatchObject({ removed: 0 });
      await h.later(1);
      expect((await h.run()).summary).toMatchObject({ removed: 1 });
    });

    it('applies a longer delay set since the warning', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      const longer = { policy: { ...POLICY, reclaimDays: 89, warn2Days: 45 } };
      expect((await h.run(longer)).summary).toMatchObject({ removed: 0 });
    });

    it('keeps the date of the first warning when the second would give an earlier one', async () => {
      const h = await setup();
      await h.seat(1, 35);
      await h.run();
      await h.later(10);
      await h.run({ policy: { ...POLICY, reclaimDays: 46 } });
      expect(h.mails()[1]).toContain('on or after 2026-06-26');
      expect((await h.store.listSeats({}))[0].warning).toMatchObject({
        removalNotBefore: '2026-06-26',
      });
    });

    it.each([
      ['an earlier idleness', { idleSince: ago(150) }],
      ['a date long gone', { removalNotBefore: dayOf(-15) }],
    ])('warns again after a warning about %s', async (_, told) => {
      const h = await setup();
      const w = warned();
      await h.seat(1, 90, { ...w, warning: { ...w.warning, ...told } });
      expect((await h.run()).summary).toMatchObject({
        removed: 0,
        warningsCancelled: 1,
        warned2: 1,
      });
    });

    it('does not remove on a warning of which nothing was kept', async () => {
      const h = await setup();
      await h.seat(1, 90, { warn2SentAt: ago(30), status: 'idle_warned' });
      expect((await h.run()).summary).toMatchObject({ removed: 0, warned2: 1 });
    });

    const giveUp = async (h: Awaited<ReturnType<typeof setup>>, n: number) => {
      await h.service.createRequest(who(n), {
        requestType: 'revoke',
        groupId: ID,
        justification: 'Done',
      });
    };

    it('does not bring back a seat given up while the warning was sent', async () => {
      const h = await setup();
      await h.seat(1, 50);
      h.send.mockImplementationOnce(async () => {
        await giveUp(h, 1);
        return { status: 'sent', provider: 'test' };
      });
      expect((await h.run()).summary).toMatchObject({
        warned2: 0,
        changedMeanwhile: 1,
      });
      expect(await h.store.listSeats({})).toEqual([]);
    });

    it('does not warn nor file anything for a seat given up during the run', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      h.hooks.listUsers = () => giveUp(h, 1);
      expect((await h.run()).summary).toMatchObject({
        removed: 0,
        changedMeanwhile: 1,
      });
      expect(await h.store.listRequests({})).toHaveLength(1);
    });

    it('whatever happens during a run, no seat given up comes back', async () => {
      let seed = 1;
      const random = (n: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
      };
      for (let round = 0; round < 8; round++) {
        const h = await setup();
        const idle = [35, 50, 90, 90, 2];
        for (const [i, days] of idle.entries()) {
          await h.seat(i + 1, days, days === 90 ? warned() : {});
        }
        const gone = new Set<number>();
        const meanwhile = async () => {
          const n = random(idle.length) + 1;
          if (gone.has(n) || random(2)) return;
          gone.add(n);
          await giveUp(h, n);
        };
        h.send.mockImplementation(async () => {
          await meanwhile();
          return { status: 'sent', provider: 'test' };
        });
        h.hooks.listUsers = meanwhile;
        await h.run();
        const held = (await h.store.listSeats({})).map(s => s.userEmail);
        for (const n of gone) expect(held).not.toContain(who(n));
        expect(await h.members()).toEqual([...held].sort());
      }
    });

    it('leaves the seats of a group no longer managed, and departed ones, to others', async () => {
      const h = await setup();
      await h.seat(1, 90, { ...warned(), status: 'departed' });
      expect((await h.run()).summary).toMatchObject({ removed: 0, warned2: 0 });
      await h.seat(2, 90, warned());
      await h.store.syncManagedGroups([]);
      expect((await h.run()).summary).toMatchObject({ seats: 0, removed: 0 });
    });

    it('stops at its time, and says so', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.seat(2, 50);
      expect((await h.run({}, Date.now() - 1)).summary).toMatchObject({
        cut: true,
        removed: 0,
        warned2: 0,
      });
    });

    it('sends nothing for an environment in shadow mode', async () => {
      const h = await setup({ envShadow: true });
      await h.seat(1, 90, warned());
      await h.seat(2, 50);
      expect((await h.run()).summary).toMatchObject({
        wouldRemove: 1,
        wouldWarn: 1,
      });
      expect(h.send).not.toHaveBeenCalled();
    });

    it('tells the manager of the final warning only, and never twice the same person', async () => {
      const h = await setup();
      await h.seat(1, 35);
      await h.run();
      expect(h.mails()).toHaveLength(1);
      await h.groups.addMember(GROUP, MANAGER);
      h.looker[MANAGER] = { login: ago(50) };
      await h.store.insertMembership({
        userEmail: MANAGER,
        groupId: ID,
        source: 'portal',
        provisionedAt: ago(200),
        lastLoginAt: ago(50),
        activityReadAt: ago(0),
        status: 'active',
      });
      h.send.mockClear();
      await h.run();
      expect(h.mails()).toHaveLength(1);
    });

    it('records each warning in the audit', async () => {
      const h = await setup();
      await h.seat(1, 50);
      await h.run();
      const { items } = await h.audit.list({
        action: 'looker.inactivity.warning',
      });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        actor: 'system:looker-activity',
        target: who(1),
        details: { removalNotBefore: '2026-06-16', warning: 'warn2' },
      });
    });

    it('says which exception names nobody, without the address', async () => {
      const h = await setup({ exceptions: [who(1), 'nobody@example.com'] });
      await h.seat(1, 90, warned());
      expect((await h.run()).summary).toMatchObject({
        unmatchedExceptions: ['inactivity.exceptions[1]'],
      });
      expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain('@');
    });

    it('records a new date before telling it', async () => {
      const h = await setup({ maxReclaimShare: 0.25 });
      await h.seat(1, 90, warned());
      await h.seat(2, 100, warned(100));
      let recorded: string | undefined;
      h.send.mockImplementation(async m => {
        if (m.text.includes('is now planned')) {
          const [seat] = await h.store.listSeats({ userEmail: who(1) });
          recorded = seat.warning?.removalNotBefore;
          throw new Error('crash');
        }
        return { status: 'sent', provider: 'test' };
      });
      await h.run();
      expect(recorded).toBe('2026-06-02');
      // A second run the same day removes nobody ahead of that date.
      expect((await h.run()).summary).toMatchObject({ removed: 0 });
    });

    it('gives who waits one new date when two environments share the ceiling', async () => {
      const h = await setup({ secondEnv: true, maxReclaimShare: 0.17 });
      for (const n of [1, 2]) await h.seat(n, 100 - n, warned(100 - n));
      for (const n of [3, 4]) {
        await h.seat(n, 100 - n, { ...warned(100 - n), groupId: OTHER_ID });
      }
      for (const n of [5, 6]) await h.seat(n, 2);
      for (const n of [7, 8]) await h.seat(n, 2, { groupId: OTHER_ID });
      // One removal a run in all, and in each environment.
      for (let i = 0; i < 4; i++) {
        expect((await h.run()).summary).toMatchObject({ removed: 1 });
        await h.later(1);
      }
      const planned = h.send.mock.calls
        .filter(([m]) => m.text.includes('is now planned'))
        .map(([m]) => m.to.join())
        .sort();
      expect(planned).toEqual([who(2), who(3), who(4)]);
    });

    it('takes the removal date away from who became an exception', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.run({ exceptions: [who(1)] });
      const [seat] = await h.store.listSeats({});
      // No warning stands; what was told is kept, for the day the exception is taken off.
      expect([seat.status, seat.warn1SentAt, seat.warn2SentAt]).toEqual([
        'active',
        undefined,
        undefined,
      ]);
      expect(seat.warning?.removalNotBefore).toBe(dayOf(-5));
    });

    it('keeps the date told through an exception added and taken off', async () => {
      const LONG = { ...POLICY, reclaimDays: 90 };
      const h = await setup({ policy: LONG });
      await h.seat(1, 50);
      await h.run();
      const told = h.mails()[0].slice(-10);
      await h.later(1);
      await h.run({ exceptions: [who(1)] });
      // The exception is taken off, and the delay was shortened meanwhile: new warnings, never a sooner removal.
      h.send.mockClear();
      let days = 1;
      while (await h.store.getSeat(ID, who(1))) {
        await h.run({ policy: POLICY });
        if (!(await h.store.getSeat(ID, who(1)))) break;
        await h.later(1);
        days += 1;
        expect(days).toBeLessThan(120);
      }
      expect(dayOf(days) >= told).toBe(true);
      const dates = h
        .mails()
        .filter(m => m.includes('may be removed'))
        .map(m => m.slice(-10));
      expect(dates.length).toBeGreaterThan(0);
      expect(dates.filter(d => d < told)).toEqual([]);
    });

    describe('in the shadow mode of the inactivity', () => {
      it('says who would be warned and removed, with their dates, and does nothing', async () => {
        const h = await setup({ inactivityShadow: true });
        await h.seat(1, 90);
        await h.seat(2, 46);
        await h.seat(3, 2);
        const { summary, error } = await h.run();
        expect(error).toBeUndefined();
        expect(summary).toMatchObject({
          inactivityShadow: true,
          wouldWarn: 2,
          removed: 0,
          warned1: 0,
          warned2: 0,
        });
        expect(summary.would).toEqual([
          {
            account: who(1),
            group: ID,
            idleDays: 90,
            wouldBeRemovedOnOrAfter: dayOf(15),
          },
          {
            account: who(2),
            group: ID,
            idleDays: 46,
            wouldBeRemovedOnOrAfter: dayOf(15),
          },
        ]);
        expect(h.send).not.toHaveBeenCalled();
        for (const s of await h.store.listSeats({})) {
          expect([s.warn1SentAt, s.warn2SentAt, s.warning]).toEqual([
            undefined,
            undefined,
            undefined,
          ]);
        }
        expect(await h.members()).toEqual([who(1), who(2), who(3)]);
      });

      it('names the first 200 and counts them all', async () => {
        const h = await setup({ inactivityShadow: true });
        for (let n = 1; n <= 201; n += 1) await h.seat(n, 90);
        const { summary } = await h.run();
        expect(summary.wouldWarn).toBe(201);
        expect(summary.would).toHaveLength(200);
      });

      it('counts for nothing once it is left: warned anew, the whole delay', async () => {
        const h = await setup({ inactivityShadow: true });
        await h.seat(1, 90);
        await h.run();
        await h.later(30);
        expect(
          (await h.run({ inactivityShadow: false })).summary,
        ).toMatchObject({ warned2: 1, removed: 0 });
      });
    });

    describe.each([
      ['switched off', { enabled: false }],
      ['put back in its shadow mode', { inactivityShadow: true }],
    ])('when the inactivity is %s', (_n, off) => {
      async function warnedSeat() {
        const h = await setup();
        await h.seat(1, 90, warned());
        return h;
      }

      it('takes every warning back, and tells the person and the manager', async () => {
        const h = await warnedSeat();
        await h.withdraw(off);
        await h.withdraw(off);
        // Nothing leaves in the time of the job that takes back.
        expect(h.send).not.toHaveBeenCalled();
        await h.outbox();
        expect(h.mails()).toEqual([
          `${who(1)} Your Looker access is no longer planned for removal`,
          `${MANAGER} A Looker seat of your team is no longer planned for removal`,
        ]);
        expect(h.send.mock.calls[1][0].text).toContain(
          'Env A, domain-alpha, Viewer: 1',
        );
        const [seat] = await h.store.listSeats({});
        expect([seat.status, seat.warn2SentAt, seat.warning]).toEqual([
          'active',
          undefined,
          undefined,
        ]);
        // Turned on again: the old warning no longer counts.
        h.send.mockClear();
        expect((await h.run()).summary).toMatchObject({
          removed: 0,
          warned2: 1,
        });
      });

      it('keeps who had a removal waiting, and says so once', async () => {
        const h = await warnedSeat();
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('down'));
        await h.run();
        h.send.mockClear();
        h.live.opts = off;
        await h.withdraw(off);
        await h.service.retryApproved();
        await h.outbox();
        expect(await h.members()).toEqual([who(1)]);
        expect(h.mails().filter(m => m.startsWith(who(1)))).toHaveLength(1);
      });

      it('says nothing in the shadow mode of the plugin', async () => {
        const h = await setup({ shadowMode: true });
        await h.seat(1, 90, warned());
        await h.withdraw(off);
        expect(h.send).not.toHaveBeenCalled();
        expect((await h.store.listSeats({}))[0].warn2SentAt).toBeDefined();
      });
    });

    it('tells no manager of a first warning taken back: they were told nothing', async () => {
      const h = await setup();
      await h.seat(1, 35);
      await h.run();
      h.send.mockClear();
      await h.withdraw({ enabled: false });
      await h.outbox();
      expect(h.mails()).toEqual([
        `${who(1)} Your Looker access is no longer planned for removal`,
      ]);
    });

    describe('the manager, on a run that warns several people', () => {
      const toManager = (h: Awaited<ReturnType<typeof setup>>) =>
        h.send.mock.calls.map(([m]) => m).filter(m => m.to[0] === MANAGER);

      it('gets one summary of the final warnings, once the run is over', async () => {
        const h = await setup();
        for (const n of [1, 2, 3]) await h.seat(n, 50);
        const inside = h.store.transaction.bind(h.store);
        let early = 0;
        jest.spyOn(h.store, 'transaction').mockImplementation(async work => {
          const done = await inside(work);
          // The sending pass runs in the middle of the run.
          await h.outbox();
          early += toManager(h).length;
          return done;
        });
        await h.run();
        expect(early).toBe(0);
        await h.outbox();
        const mails = toManager(h);
        expect(mails.map(m => m.subject)).toEqual([
          expect.stringMatching(
            /^3 Looker seats of your team may be removed, the first on or after \d{4}-\d{2}-\d{2}$/,
          ),
        ]);
        for (const n of [1, 2, 3]) expect(mails[0].text).toContain(who(n));
      });

      it('is told only of those still warned when it leaves, with the date they have then', async () => {
        const h = await setup();
        for (const n of [1, 2, 3]) await h.seat(n, 50);
        await h.run();
        const [first, second] = await h.store.listSeats({});
        await h.store.updateMembership(first.id, {
          warn2SentAt: null,
        });
        await h.store.updateMembership(second.id, {
          warning: { ...second.warning!, removalNotBefore: '2099-01-01' },
        });
        await h.outbox();
        const [mail] = toManager(h);
        expect(mail.text).not.toContain(first.userEmail);
        expect(mail.text).toContain(`${second.userEmail}`);
        expect(mail.text).toContain('2099-01-01');
      });

      it('names the first 200 and counts the others', async () => {
        const h = await setup();
        for (let n = 1; n <= 201; n += 1) await h.seat(n, 50);
        await h.run();
        await h.outbox();
        const [mail] = toManager(h);
        expect(mail.subject.startsWith('201 Looker seats')).toBe(true);
        expect(
          mail.text.split('\n').filter(l => l.startsWith('- ')),
        ).toHaveLength(200);
        expect(mail.text).toContain('and 1 more');
      });
    });

    it('sends the mails about requests before the mass mails', async () => {
      const h = await setup();
      for (let n = 1; n <= 120; n += 1) await h.seat(n, 90, warned());
      await h.withdraw({ enabled: false });
      await h.service.createRequest(who(999), {
        requestType: 'grant',
        groupId: ID,
        justification: 'Dashboards',
      });
      await h.outbox();
      expect(h.send.mock.calls[0][0].topic).toBe('looker.requestApproved');
    });

    it('keeps the last run of each job, without the names, however old', async () => {
      const h = await setup();
      await knex(LOOKER_TABLES.jobRuns).del();
      const start = async (job: string, days: number) => {
        const run = await h.store.startJobRun(job, 'manual', who(9));
        await h.store.finishJobRun(run, 'succeeded', {
          seats: 1,
          would: [{ account: who(1) }],
        });
        await knex(LOOKER_TABLES.jobRuns)
          .where({ id: run })
          .update({ started_at: new Date(Date.now() - days * DAY) });
        return run;
      };
      await start('looker-activity', 200);
      const last = await start('looker-activity', 100);
      const other = await start('looker-sync', 300);
      await h.store.purgeJobRuns(new Date(Date.now() - 90 * DAY));
      const kept = await h.store.listJobRuns();
      expect(kept.map(r => r.id).sort()).toEqual([last, other].sort());
      expect(JSON.stringify(kept)).not.toContain('@');
      expect(kept[0].summary).toEqual({ seats: 1 });
    });

    it('takes nothing back while the inactivity is on', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.withdraw();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('tells the manager too of an exception, and once', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.withdraw({ exceptions: [who(1)] });
      await h.run({ exceptions: [who(1)] });
      await h.outbox();
      expect(h.mails()).toEqual([
        `${who(1)} Your Looker access is no longer planned for removal`,
        `${MANAGER} A Looker seat of your team is no longer planned for removal`,
      ]);
      // The date told is kept for the day the exception is taken off.
      expect((await h.store.listSeats({}))[0].warning).toBeDefined();
    });

    const lifted = (h: Awaited<ReturnType<typeof setup>>) =>
      h.mails().filter(m => m.includes('no longer planned'));

    it('sends the summary of a manager once, however many seats it counts', async () => {
      const h = await setup();
      for (const n of [1, 2]) await h.seat(n, 90, warned());
      await h.withdraw({ enabled: false });
      await h.outbox();
      await h.later(2);
      await h.outbox();
      expect(lifted(h).filter(m => m.startsWith(MANAGER))).toHaveLength(1);
    });

    it('says nothing of a seat given up and granted anew since', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.withdraw({ enabled: false });
      const [old] = await h.store.listSeats({});
      await h.store.updateMembership(old.id, { status: 'reclaimed' });
      await h.seat(1, 1);
      await h.outbox();
      expect(lifted(h)).toEqual([]);
    });

    it('tells who becomes an exception that the date no longer holds, once', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.run({ exceptions: [who(1)] });
      await h.run({ exceptions: [who(1)] });
      await h.outbox();
      expect(lifted(h).filter(m => m.startsWith(who(1)))).toEqual([
        `${who(1)} Your Looker access is no longer planned for removal`,
      ]);
      expect(h.send.mock.calls[0][0].text).toContain(dayOf(-5));
    });

    it('loses no mail when the mail server is down', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      h.send.mockResolvedValue({ status: 'failed', provider: 'test' });
      await h.run({ exceptions: [who(1)] });
      await h.outbox();
      h.send.mockClear();
      h.send.mockResolvedValue({ status: 'sent', provider: 'test' });
      await h.later(1);
      await h.outbox();
      expect(h.send.mock.calls.map(c => c[0].to[0]).sort()).toEqual([
        MANAGER,
        who(1),
      ]);
    });

    it('says nothing of a warning taken back once a new one stands', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.withdraw({ enabled: false });
      await h.run();
      h.send.mockClear();
      await h.outbox();
      expect(lifted(h)).toEqual([]);
    });

    it('says it again of a seat warned and taken back a second time', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.withdraw({ enabled: false });
      await h.outbox();
      await h.run();
      await h.withdraw({ enabled: false });
      h.send.mockClear();
      await h.outbox();
      expect(lifted(h)).toHaveLength(2);
    });

    it('holds the summary of a manager until every seat is taken back', async () => {
      const h = await setup();
      for (const n of [1, 2]) await h.seat(n, 90, warned());
      const inside = h.store.transaction.bind(h.store);
      const early: string[] = [];
      jest.spyOn(h.store, 'transaction').mockImplementation(async work => {
        const done = await inside(work);
        // The sending pass runs between two seats.
        await h.outbox();
        early.push(...lifted(h).filter(m => m.startsWith(MANAGER)));
        return done;
      });
      await h.withdraw({ enabled: false });
      expect(early).toEqual([]);
      await h.outbox();
      expect(lifted(h).filter(m => m.startsWith(MANAGER))).toEqual([
        `${MANAGER} 2 Looker seats of your team are no longer planned for removal`,
      ]);
    });

    it('takes 5,000 warnings back without sending, and writes one summary a manager', async () => {
      const h = await setup({ secondEnv: true });
      const seats = Array.from({ length: 5000 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        user_email: `many-${i}@example.com`,
        group_id: ID,
        source: 'portal',
        status: 'idle_warned',
        provisioned_at: ago(200),
        warn2_sent_at: ago(30),
        warning_json: JSON.stringify(warned().warning),
      }));
      await knex.batchInsert(LOOKER_TABLES.memberships, seats, 1000);
      const started = Date.now();
      await h.withdraw({ enabled: false });
      expect(Date.now() - started).toBeLessThan(60_000);
      expect(h.send).not.toHaveBeenCalled();
      const queued = await knex(LOOKER_TABLES.outbox).count({ n: '*' });
      expect(Number(queued[0].n)).toBe(10_000);
      // One pass: the whole summary leaves as one mail, the rest goes on at the next ones.
      await h.outbox();
      const summaries = lifted(h).filter(m => m.startsWith(MANAGER));
      expect(summaries).toEqual([
        `${MANAGER} 5000 Looker seats of your team are no longer planned for removal`,
      ]);
      expect(h.send.mock.calls.length).toBeLessThanOrEqual(100);
    }, 110_000);

    it('says nothing of it in shadow mode, nor to who was told nothing', async () => {
      const shadow = await setup({ shadowMode: true });
      await shadow.seat(1, 90, warned());
      await shadow.run({ exceptions: [who(1)] });
      expect(shadow.send).not.toHaveBeenCalled();
      const h = await setup();
      await h.seat(1, 2);
      await h.run({ exceptions: [who(1)] });
      await h.outbox();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('takes a warning back without a word in an environment in shadow mode, and counts only real ones', async () => {
      const h = await setup({ envShadow: true });
      await h.seat(1, 90, warned());
      await h.seat(2, 90);
      const { summary } = await h.run({ exceptions: [who(1), who(2)] });
      expect(summary).toMatchObject({ exceptions: 2, warningsCancelled: 1 });
      await h.outbox();
      expect(h.send).not.toHaveBeenCalled();
    });

    it.each([
      ['somebody asked for', 'approver@example.com', 0],
      ['of the job', 'system:looker-activity', 1],
    ])(
      'while a removal %s waits, says so only if nothing will be removed',
      async (_n, by, told) => {
        const h = await setup();
        await h.seat(1, 90, warned());
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('down'));
        await h.service.createRequest(
          by,
          {
            requestType: 'revoke',
            groupId: ID,
            targetEmail: who(1),
            justification: 'x',
          },
          { isAdmin: true },
        );
        await h.run({ exceptions: [who(1)] });
        await h.outbox();
        expect(lifted(h).filter(m => m.startsWith(who(1)))).toHaveLength(told);
      },
    );

    it('lets a new idleness have its own date, whatever an exception had left', async () => {
      const h = await setup({ policy: { ...POLICY, reclaimDays: 90 } });
      await h.seat(1, 50);
      await h.run();
      const old = h.mails()[0].slice(-10);
      await h.run({ exceptions: [who(1)] });
      // Used since: the old date is about another idleness.
      await knex(LOOKER_TABLES.memberships).update({ last_login_at: ago(31) });
      h.looker[who(1)] = { login: ago(31) };
      h.send.mockClear();
      // The delay was shortened meanwhile: the new date is sooner than the old one, and rightly so.
      await h.run({ policy: POLICY });
      const [mail] = h.mails();
      expect(mail.slice(-10) < old).toBe(true);
    });

    it.each([
      ['the directory does not confirm', 'unknown'],
      ['Looker no longer names', 'unnamed'],
    ])(
      'warns once who %s, then says so at each run, and warns anew once it is settled',
      async (_, how) => {
        const h = await setup();
        await h.seat(1, 90);
        await h.seat(2, 2);
        if (how === 'unknown') h.accounts[who(1)] = 'unknown';
        else delete h.looker[who(1)];
        for (let i = 0; i < 12; i++) {
          await h.run();
          await h.later(10);
        }
        expect(h.mails().filter(m => m.startsWith(who(1)))).toHaveLength(1);
        expect((await h.run()).summary).toMatchObject({
          [how === 'unknown' ? 'unconfirmed' : 'unreadBeforeRemoval']: 1,
          removed: 0,
        });
        const { total } = await h.audit.list({
          action: 'looker.inactivity.blocked',
          target: who(1),
        });
        expect(total).toBe(1);
        // Settled, months after the date told: told again before anything.
        h.accounts[who(1)] = 'active';
        h.looker[who(1)] = { login: ago(90) };
        h.send.mockClear();
        expect((await h.run()).summary).toMatchObject({ removed: 0 });
        expect((await h.run()).summary).toMatchObject({
          removed: 0,
          warned2: 1,
        });
      },
    );

    it('is not a plain success when Looker could not be read before a removal', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      h.hooks.down = true;
      expect((await h.run()).error).toBe('not_read_before_removal');
      h.hooks.down = false;
      expect((await h.run()).error).toBeUndefined();
    });

    it('reads Looker once for the removals of a minute, and again after', async () => {
      const calls = async (pause: number) => {
        const h = await setup();
        await h.seat(1, 90, warned());
        await h.seat(2, 90, warned());
        let reads = 0;
        h.hooks.listUsers = async () => {
          reads += 1;
        };
        const remove = h.groups.removeMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'removeMember')
          .mockImplementation(async (...args) => {
            h.tick(pause);
            return remove(...args);
          });
        await h.run();
        return reads;
      };
      await expect(calls(1_000)).resolves.toBe(1);
      await expect(calls(61_000)).resolves.toBe(2);
    });

    it('cancels nothing in shadow mode', async () => {
      const h = await setup({ shadowMode: true });
      const w = warned();
      await h.seat(1, 90, {
        ...w,
        warning: { ...w.warning, removalNotBefore: dayOf(-15) },
      });
      expect((await h.run()).summary).toMatchObject({ warningsCancelled: 0 });
      expect((await h.store.listSeats({}))[0].warn2SentAt).toBeDefined();
    });

    it('stops the removals at its time', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      await h.seat(2, 90, warned());
      const remove = h.groups.removeMember.bind(h.groups);
      jest
        .spyOn(h.groups, 'removeMember')
        .mockImplementationOnce(async (...args) => {
          await new Promise(r => setTimeout(r, 3_100));
          return remove(...args);
        });
      expect((await h.run({}, Date.now() + 3_000)).summary).toMatchObject({
        removed: 1,
        cut: true,
      });
    });

    it('writes no new date to a seat given up while it waited for the ceiling', async () => {
      const h = await setup({ maxReclaimShare: 0.25 });
      await h.seat(1, 100, warned(100));
      await h.seat(2, 90, warned(90));
      h.hooks.listUsers = () => giveUp(h, 2);
      expect((await h.run()).summary).toMatchObject({
        removed: 1,
        changedMeanwhile: 1,
      });
      expect(h.mails().filter(m => m.includes('on or after'))).toEqual([]);
    });

    it('leaves a seat whose warning changed during the run', async () => {
      const h = await setup();
      const seat = await h.seat(1, 90, warned());
      h.hooks.listUsers = async () => {
        await h.store.updateMembership(seat.id, { warn2SentAt: ago(1) });
      };
      expect((await h.run()).summary).toMatchObject({
        removed: 0,
        changedMeanwhile: 1,
      });
    });

    it('sends one e-mail of a removal that a retry writes', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      const remove = jest
        .spyOn(h.groups, 'removeMember')
        .mockRejectedValueOnce(new Error('down'));
      expect((await h.run()).summary).toMatchObject({ removalPending: 1 });
      await h.outbox();
      expect(h.mails()).toEqual([]);
      remove.mockRestore();
      await h.service.retryApproved('system:retry');
      await h.run();
      await h.outbox();
      expect(h.mails().filter(m => m.startsWith(who(1)))).toEqual([
        `${who(1)} Looker access removed`,
      ]);
      const to = (who_: string) =>
        h.send.mock.calls.map(([m]) => m).filter(m => m.to[0] === who_);
      expect(to(who(1))[0].text).toContain('removed because it was not used');
      expect(to(MANAGER)).toHaveLength(1);
      expect(to(MANAGER)[0].subject).toBe(
        'A Looker seat of your team was removed',
      );
      expect(to(MANAGER)[0].text).toContain(who(1));
    });

    type H = Awaited<ReturnType<typeof setup>>;
    const removals = async (h: H) =>
      (await h.store.listRequests({})).filter(x => x.requestType === 'revoke');
    /** The write reaches Google, its answer is lost. */
    const lands = (h: H) => {
      const real = h.groups.removeMember.bind(h.groups);
      return jest
        .spyOn(h.groups, 'removeMember')
        .mockImplementationOnce(async (...args) => {
          await real(...args);
          throw new Error('timeout');
        });
    };
    const sentTo = async (h: H, account: string) => {
      await h.outbox();
      return h.send.mock.calls.map(([m]) => m).filter(m => m.to[0] === account);
    };

    /** A removal the job filed whose write was refused once. */
    async function refused(o: Opts = {}) {
      const h = await setup(o);
      await h.seat(1, 90, warned());
      const remove = jest
        .spyOn(h.groups, 'removeMember')
        .mockRejectedValueOnce(new Error('down'));
      expect((await h.run()).summary).toMatchObject({ removalPending: 1 });
      const retry = async () => {
        await h.service.retryApproved('system:retry');
        const [r] = await removals(h);
        return [r.status, await h.store.getSeat(ID, who(1))] as const;
      };
      return { h, remove, retry };
    }

    it.each([
      ['signed in', { login: ago(0) }],
      ['run a query', { login: ago(90), query: ago(0) }],
    ])(
      'keeps the access of who %s while a refused removal waited',
      async (_n, seen) => {
        const { h, retry } = await refused();
        h.looker[who(1)] = seen;
        const [status, seat] = await retry();
        expect(status).toBe('rejected');
        expect(seat).toMatchObject({ status: 'active' });
        expect(seat!.warning).toBeUndefined();
        expect(await h.members()).toContain(who(1));
        await h.outbox();
        expect(h.mails()).toEqual([]);
      },
    );

    it('keeps the access of who became an exception meanwhile', async () => {
      const { h, retry } = await refused();
      h.live.opts = { exceptions: [who(1)] };
      expect((await retry())[0]).toBe('rejected');
    });

    it('removes nothing on a retry that cannot read Looker, and does once it can', async () => {
      const { h, retry } = await refused();
      h.hooks.down = true;
      expect((await retry())[0]).toBe('approved');
      h.hooks.down = false;
      expect((await retry())[0]).toBe('revoked');
    });

    it('writes on a retry the removal of who is still idle', async () => {
      const { retry } = await refused();
      expect((await retry())[0]).toBe('revoked');
    });

    it('looks at no activity to write again a removal somebody asked', async () => {
      const h = await setup();
      await h.seat(1, 2);
      jest
        .spyOn(h.groups, 'removeMember')
        .mockRejectedValueOnce(new Error('down'));
      await h.service.createRequest(
        'approver@example.com',
        {
          requestType: 'revoke',
          groupId: ID,
          targetEmail: who(1),
          justification: 'Left the team',
        },
        { isAdmin: true },
      );
      h.looker[who(1)] = { login: ago(0) };
      await h.service.retryApproved('system:retry');
      expect(await h.store.getSeat(ID, who(1))).toBeUndefined();
    });

    it('gives one date each as the ceiling shrinks with the seats', async () => {
      const h = await setup({ maxReclaimShare: 0.5 });
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
        await h.seat(n, 100 - n, warned(100 - n));
      }
      for (let i = 0; i < 12; i++) {
        await h.run();
        await h.later(1);
      }
      expect(await h.store.listSeats({})).toHaveLength(0);
      const planned = h.send.mock.calls
        .filter(([m]) => m.text.includes('is now planned'))
        .map(([m]) => m.to.join());
      expect(planned).toEqual([...new Set(planned)]);
    });

    it('writes the removal a replacement needs, whatever the activity', async () => {
      const h = await setup();
      await h.seat(1, 90, warned());
      // The replacement is filed first, and its add waits.
      jest
        .spyOn(h.groups, 'addMember')
        .mockRejectedValueOnce(new Error('down'));
      await h.service.replace(
        'approver@example.com',
        {
          groupId: ID,
          incomingUserEmail: who(2),
          outgoingUserEmail: who(1),
          reason: 'team change',
        },
        { isAdmin: true },
      );
      // The job files its removal meanwhile, then the replacement takes it over; both writes are refused.
      const remove = jest
        .spyOn(h.groups, 'removeMember')
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'));
      expect((await h.run()).summary).toMatchObject({ removalPending: 1 });
      await h.service.retryApproved('system:retry');
      remove.mockRestore();
      h.looker[who(1)] = { login: ago(0) };
      await h.service.retryApproved('system:retry');
      expect(await h.store.getSeat(ID, who(1))).toBeUndefined();
      expect(await h.members()).toEqual([who(2)]);
      const [mail] = await sentTo(h, who(1));
      expect(mail.text).toContain('given to somebody else');
    });

    describe('what is true of a removal between its first try and its end', () => {
      /** Filed by the job, the write not taken; `landed`: Google did it all the same. */
      async function waiting(landed = false, o: Opts = {}) {
        const h = await setup(o);
        await h.seat(1, 90, warned());
        if (landed) lands(h);
        else {
          jest
            .spyOn(h.groups, 'removeMember')
            .mockRejectedValueOnce(new Error('down'));
        }
        expect((await h.run()).summary).toMatchObject({ removalPending: 1 });
        const retry = async (deadline?: number) => {
          await h.service.retryApproved('system:retry', deadline);
          return (await removals(h))[0].status;
        };
        const ask = (by: string) =>
          h.service.createRequest(
            by,
            {
              requestType: 'revoke',
              groupId: ID,
              targetEmail: who(1),
              justification: 'x',
            },
            { isAdmin: true },
          );
        return { h, retry, ask };
      }
      const added = async () =>
        (await knex(LOOKER_TABLES.audit)).filter(
          a => a.action === 'looker.membership.add',
        );

      it('adds back whoever used the seat and was removed at Google all the same', async () => {
        const { h, retry } = await waiting(true);
        expect(await h.members()).toEqual([]);
        h.looker[who(1)] = { login: ago(0) };
        expect(await retry()).toBe('rejected');
        expect(await h.members()).toEqual([who(1)]);
        expect(await added()).toHaveLength(1);
        expect(await h.store.getSeat(ID, who(1))).toBeDefined();
      });

      it('writes nothing for who is still a member', async () => {
        const { h, retry } = await waiting();
        h.looker[who(1)] = { login: ago(0) };
        expect(await retry()).toBe('rejected');
        expect(await added()).toHaveLength(0);
      });

      it('closes nothing while the membership cannot be read', async () => {
        const { h, retry } = await waiting(true);
        h.looker[who(1)] = { login: ago(0) };
        const down = async () => {
          throw new Error('down');
        };
        jest.spyOn(h.groups, 'listMembers').mockImplementation(down);
        jest.spyOn(h.groups, 'lookupMember').mockImplementation(down);
        expect(await retry()).toBe('approved');
      });

      it('closes nothing while the account cannot be added back, and does once it is', async () => {
        const { h, retry } = await waiting(true);
        h.looker[who(1)] = { login: ago(0) };
        jest
          .spyOn(h.groups, 'addMember')
          .mockRejectedValueOnce(new Error('down'));
        expect(await retry()).toBe('approved');
        expect(await retry()).toBe('rejected');
        expect(await h.members()).toEqual([who(1)]);
      });

      it('records the removal when Google refuses for good to take the account back', async () => {
        const { h, retry } = await waiting(true);
        h.looker[who(1)] = { login: ago(0) };
        jest
          .spyOn(h.groups, 'addMember')
          .mockRejectedValueOnce(
            new GcpCoreError('INVALID_REQUEST', 'no such account'),
          );
        expect(await retry()).toBe('revoked');
        expect(await h.store.getSeat(ID, who(1))).toBeUndefined();
      });

      it.each([
        ['an administrator', 'approver@example.com', ['was removed. Ask']],
        ['the person', who(1), []],
        ['the departure', 'system:looker-sync', []],
      ])(
        'lets %s take it over: one removal, its own words',
        async (_n, by, words) => {
          const { h, ask } = await waiting();
          expect((await ask(by)).status).toBe('revoked');
          expect(await removals(h)).toHaveLength(1);
          const mails = await sentTo(h, who(1));
          expect(mails).toHaveLength(words.length);
          words.forEach((w, i) => expect(mails[i].text).toContain(w));
          // The manager is told of removals for inactivity only.
          expect(await sentTo(h, MANAGER)).toHaveLength(0);
        },
      );

      it('refuses a second removal asked by somebody', async () => {
        const { h, ask } = await waiting();
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('down'));
        await ask('approver@example.com');
        await expect(ask('approver@example.com')).rejects.toMatchObject({
          code: 'DUPLICATE_REQUEST',
        });
      });

      it('refuses the job a second removal of its own', async () => {
        const { ask } = await waiting();
        await expect(ask('system:looker-activity')).rejects.toMatchObject({
          code: 'DUPLICATE_REQUEST',
        });
      });

      it('keeps what took it over while the activity was being read', async () => {
        const { h, retry, ask } = await waiting();
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('down'));
        h.looker[who(1)] = { login: ago(0) };
        h.hooks.listUsers = async () => {
          h.hooks.listUsers = undefined;
          await ask('approver@example.com');
        };
        expect(await retry()).toBe('approved');
        expect(await retry()).toBe('revoked');
      });

      it('adds nobody back once somebody asked for the removal', async () => {
        const { h, retry, ask } = await waiting(true);
        h.looker[who(1)] = { login: ago(0) };
        h.hooks.listUsers = async () => {
          h.hooks.listUsers = undefined;
          jest
            .spyOn(h.groups, 'removeMember')
            .mockRejectedValueOnce(new Error('down'));
          await ask('approver@example.com');
        };
        expect(await retry()).toBe('approved');
        expect(await added()).toHaveLength(0);
        expect(await h.members()).toEqual([]);
      });

      /** An administrator removes while the account is being added back. */
      async function takenOverDuringTheAdd(
        fails: 'nothing' | 'the take-over' | 'the take-back',
        lost = false,
      ) {
        const w = await waiting(true);
        w.h.looker[who(1)] = { login: ago(0) };
        const add = w.h.groups.addMember.bind(w.h.groups);
        // The plain client again, under new spies.
        jest.spyOn(w.h.groups, 'removeMember').mockRestore();
        const remove = w.h.groups.removeMember.bind(w.h.groups);
        jest
          .spyOn(w.h.groups, 'addMember')
          .mockImplementationOnce(async (...args) => {
            const spy = jest.spyOn(w.h.groups, 'removeMember');
            if (fails === 'the take-over') {
              spy.mockRejectedValueOnce(new Error('down'));
            }
            if (fails === 'the take-back') {
              spy
                .mockImplementationOnce(remove)
                .mockRejectedValueOnce(new Error('down'));
            }
            await w.ask('approver@example.com');
            const done = await add(...args);
            if (lost) throw new Error('timeout');
            return done;
          });
        await w.retry();
        return w;
      }

      it.each([
        ['nothing', false],
        ['the take-over', false],
        ['the take-back', false],
        ['nothing', true],
      ] as const)(
        'takes the add back when somebody removes meanwhile (%s fails, answer lost: %s)',
        async (fails, lost) => {
          const { h, retry } = await takenOverDuringTheAdd(fails, lost);
          // Written again at once, not left to the next run.
          expect((await removals(h))[0].status).toBe('revoked');
          await retry();
          expect(await h.members()).toEqual([]);
          expect(await h.store.getSeat(ID, who(1))).toBeUndefined();
          expect(
            (await h.store.listRequests({ statuses: ['approved'] })).length,
          ).toBe(0);
        },
      );

      it('takes the add back when the removal comes between the add and the closing', async () => {
        const { h, retry, ask } = await waiting(true);
        h.looker[who(1)] = { login: ago(0) };
        const add = h.groups.addMember.bind(h.groups);
        const cause = h.store.removalCause.bind(h.store);
        let landed = false;
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (...args) => {
            landed = true;
            return add(...args);
          });
        // The first look after the add says inactivity still; the administrator comes right after it.
        jest.spyOn(h.store, 'removalCause').mockImplementation(async id => {
          const seen = await cause(id);
          if (landed) {
            landed = false;
            // Their own write is not taken.
            jest
              .spyOn(h.groups, 'removeMember')
              .mockRejectedValueOnce(new Error('down'));
            await ask('approver@example.com');
          }
          return seen;
        });
        expect(await retry()).toBe('revoked');
        expect(await h.members()).toEqual([]);
      });

      it('keeps the words and the ticket of who takes a removal over', async () => {
        const { h } = await waiting();
        await h.service.createRequest(
          'approver@example.com',
          {
            requestType: 'revoke',
            groupId: ID,
            targetEmail: who(1),
            justification: 'Left the team',
            ticketRef: 'OPS-42',
          },
          { isAdmin: true },
        );
        const { items } = await h.audit.list({
          action: 'looker.request.take_over',
        });
        expect(items[0]).toMatchObject({
          reason: 'Left the team',
          ticketRef: 'OPS-42',
        });
      });

      it('counts the retries of each seat on its own', async () => {
        const h = await setup({ secondEnv: true });
        await h.seat(1, 90, warned());
        await h.seat(1, 90, { ...warned(), groupId: OTHER_ID });
        h.looker[who(9)] = { login: ago(1) };
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('down'))
          .mockRejectedValueOnce(new Error('down'));
        expect((await h.run()).summary).toMatchObject({ removalPending: 2 });
        delete h.looker[who(1)];
        for (let i = 1; i < 8; i++) await h.service.retryApproved();
        expect((await removals(h)).map(r => r.status)).toEqual([
          'approved',
          'approved',
        ]);
        await h.service.retryApproved();
        expect((await removals(h)).map(r => r.status)).toEqual([
          'rejected',
          'rejected',
        ]);
      });

      it('records as removed an unnamed account that is out of the group already', async () => {
        const { h, retry } = await waiting(true);
        delete h.looker[who(1)];
        h.looker[who(9)] = { login: ago(1) };
        for (let i = 1; i < 8; i++) await retry();
        expect(await retry()).toBe('revoked');
        expect(await added()).toHaveLength(0);
      });

      it('undoes nothing when another retry has kept the seat already', async () => {
        const { h, retry } = await waiting(true);
        h.looker[who(1)] = { login: ago(0) };
        const add = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (...args) => {
            // A second retry runs from end to end while the first one adds.
            expect(await retry()).toBe('rejected');
            return add(...args);
          });
        expect(await retry()).toBe('rejected');
        expect(await h.members()).toEqual([who(1)]);
        expect(await h.store.getSeat(ID, who(1))).toBeDefined();
      });

      it('adds nothing when the request ended while the membership was read', async () => {
        const { h, retry, ask } = await waiting(true);
        h.looker[who(1)] = { login: ago(0) };
        const look = h.groups.lookupMember!.bind(h.groups);
        jest
          .spyOn(h.groups, 'lookupMember')
          .mockImplementationOnce(async (...args) => {
            const seen = await look(...args);
            await ask('approver@example.com');
            return seen;
          });
        h.logger.warn.mockClear();
        expect(await retry()).toBe('revoked');
        expect(await added()).toHaveLength(0);
        expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain(
          'Retry of request',
        );
      });

      it('takes nothing back of an add that was not sent', async () => {
        const { h, retry, ask } = await waiting(true);
        h.looker[who(1)] = { login: ago(0) };
        const { writer } = (h.service as any).o;
        jest.spyOn(writer, 'add').mockImplementationOnce(async () => {
          await ask('approver@example.com');
          return { executed: false };
        });
        const remove = jest.spyOn(writer, 'remove');
        await retry();
        // The administrator's own removal, and no second one.
        expect(remove).toHaveBeenCalledTimes(1);
      });

      const runs = async (h: H) =>
        (await h.store.listJobRuns()).filter(
          j => j.summary?.error === 'removal_not_confirmed',
        );

      it('gives up, and says it to the administrators, on an account Looker no longer names', async () => {
        await knex(LOOKER_TABLES.jobRuns).del();
        const { h, retry } = await waiting();
        delete h.looker[who(1)];
        // An answer that names nobody at all is a failed read.
        h.looker[who(9)] = { login: ago(1) };
        for (let i = 1; i < 8; i++) expect(await retry()).toBe('approved');
        expect(await runs(h)).toHaveLength(0);
        expect(await retry()).toBe('rejected');
        expect(await runs(h)).toHaveLength(1);
        expect(JSON.stringify(await runs(h))).not.toContain('@');
        // Held back, not warned again, even when no run came before its date was long gone.
        await h.later(30);
        expect((await h.run()).summary).toMatchObject({
          removed: 0,
          removalPending: 0,
          warned1: 0,
          warned2: 0,
          warningsCancelled: 0,
        });
      });

      it('waits as long as Looker is down, or its row unreadable', async () => {
        const { h, retry } = await waiting();
        h.hooks.down = true;
        for (let i = 0; i < 10; i++) expect(await retry()).toBe('approved');
        h.hooks.down = false;
        h.looker[who(1)] = { login: 'yesterday' };
        for (let i = 0; i < 10; i++) expect(await retry()).toBe('approved');
      });

      it('drops it when the job was switched off', async () => {
        const { h, retry } = await waiting();
        h.live.opts = { enabled: false };
        expect(await retry()).toBe('rejected');
      });

      it('warns nobody anew while it waits', async () => {
        const { h } = await waiting();
        h.send.mockClear();
        await h.later(30);
        expect((await h.run()).summary).toMatchObject({
          warned1: 0,
          warned2: 0,
          removalPending: 1,
        });
        expect(h.send).not.toHaveBeenCalled();
      });

      it('reads Looker once a minute for all the retries, and not after its time', async () => {
        const h = await setup();
        for (const n of [1, 2]) await h.seat(n, 90, warned());
        let reads = 0;
        h.hooks.listUsers = async () => {
          reads += 1;
        };
        let clock = NOW;
        const recheck = createRemovalRecheck({
          store: h.store,
          config: config({}),
          lookerFor: h.lookerFor,
          logger: h.logger,
          now: () => new Date(clock),
        });
        const ask = (n: number, deadline?: number) =>
          recheck(
            {
              id: `removal-${n}`,
              groupId: ID,
              targetEmail: who(n),
              createdAt: ago(0),
            },
            deadline,
          );
        expect([await ask(1), await ask(2)]).toEqual(['unused', 'unused']);
        expect(reads).toBe(1);
        // Out of time, even with a reading at hand.
        expect(await ask(1, Date.now() - 1)).toBe('unknown');
        clock += 61_000;
        await ask(1);
        expect(reads).toBe(2);
        clock += 61_000;
        expect(await ask(1, Date.now() - 1)).toBe('unknown');
        expect(reads).toBe(2);
        // A failed read is not kept.
        h.hooks.down = true;
        expect(await ask(1)).toBe('unknown');
        h.hooks.down = false;
        expect(await ask(1)).toBe('unused');
      });

      it('tells a manager removed for inactivity once', async () => {
        const h = await setup();
        await h.groups.addMember(GROUP, MANAGER);
        h.looker[MANAGER] = { login: ago(90) };
        await h.store.insertMembership({
          userEmail: MANAGER,
          groupId: ID,
          source: 'portal',
          provisionedAt: ago(200),
          lastLoginAt: ago(90),
          activityReadAt: ago(0),
          ...warned(),
        });
        await h.run();
        expect(await sentTo(h, MANAGER)).toHaveLength(1);
      });

      it('never removes before the last date told, whatever Google refuses', async () => {
        for (let seed = 1; seed <= 12; seed++) {
          let x = seed * 2654435761;
          const random = (n: number) => {
            x = (x * 1103515245 + 12345) % 2147483648;
            return Math.floor((x / 2147483648) * n);
          };
          const h = await setup();
          await h.seat(1, 20);
          const remove = h.groups.removeMember.bind(h.groups);
          // Google refuses for a while from the first write on, and now and then afterwards.
          let days = 0;
          let outage: number | undefined;
          const length = 5 + random(60);
          jest
            .spyOn(h.groups, 'removeMember')
            .mockImplementation(async (...args) => {
              outage ??= days + length;
              if (days < outage || random(3) === 0) throw new Error('down');
              return remove(...args);
            });
          let told: string | undefined;
          let mails = 0;
          for (let i = 0; i < 120; i++) {
            const step = 1 + random(12);
            days += step;
            await h.later(step);
            const pending = (await removals(h)).some(
              r => r.status === 'approved',
            );
            await h.run();
            await h.service.retryApproved('system:retry');
            const dates = h.send.mock.calls
              .slice(mails)
              .flatMap(([m]) =>
                m.subject.startsWith('Your Looker access may be removed')
                  ? [m.subject.slice(-10)]
                  : [],
              );
            mails = h.send.mock.calls.length;
            // While a removal waits, no other date is told.
            expect([seed, pending ? dates : []]).toEqual([seed, []]);
            told = dates.at(-1) ?? told;
            if (!(await h.store.getSeat(ID, who(1)))) break;
          }
          expect(await h.store.getSeat(ID, who(1))).toBeUndefined();
          expect([seed, dayOf(days) >= told!]).toEqual([seed, true]);
        }
      });
    });

    it('stops writing new dates at its time', async () => {
      const h = await setup({ maxReclaimShare: 0.25 });
      for (const n of [1, 2, 3, 4]) {
        await h.seat(n, 100 - n, warned(100 - n));
      }
      const remove = h.groups.removeMember.bind(h.groups);
      jest
        .spyOn(h.groups, 'removeMember')
        .mockImplementation(async (...args) => remove(...args));
      h.send.mockImplementationOnce(async () => {
        await new Promise(r => setTimeout(r, 2_100));
        return { status: 'sent', provider: 'test' };
      });
      await h.run({}, Date.now() + 2_000);
      expect(
        h.send.mock.calls.filter(([m]) => m.text.includes('is now planned')),
      ).toHaveLength(1);
    });

    it('gives each of two unequal environments under one ceiling one new date', async () => {
      const h = await setup({ secondEnv: true, maxReclaimShare: 0.25 });
      const first = [1, 2, 3, 4, 5, 6];
      for (const n of first) await h.seat(n, 100 - n, warned(100 - n));
      for (const n of [11, 12]) await h.seat(n, 2);
      for (const n of [7, 8]) {
        await h.seat(n, 80 - n, { ...warned(80 - n), groupId: OTHER_ID });
      }
      for (const n of [13, 14, 15, 16, 17, 18, 19, 20, 21, 22]) {
        await h.seat(n, 2, { groupId: OTHER_ID });
      }
      for (let i = 0; i < 10; i++) {
        await h.run();
        await h.later(1);
      }
      expect(
        (await h.store.listRequests({})).filter(r => r.status === 'revoked'),
      ).toHaveLength(8);
      const planned = h.send.mock.calls
        .filter(([m]) => m.text.includes('is now planned'))
        .map(([m]) => m.to.join());
      expect(planned).toEqual([...new Set(planned)]);
    });

    it('says both that the ceiling was reached and that Looker was not read', async () => {
      const h = await setup({ secondEnv: true, maxReclaimShare: 0.2 });
      for (const n of [1, 2]) await h.seat(n, 100 - n, warned(100 - n));
      for (const n of [3, 4, 5, 6]) await h.seat(n, 2);
      await h.seat(7, 80, { ...warned(80), groupId: OTHER_ID });
      for (const n of [8, 9, 10]) await h.seat(n, 2, { groupId: OTHER_ID });
      // The first environment is read, the second one is not.
      let reads = 0;
      h.hooks.listUsers = async () => {
        reads += 1;
        if (reads > 1) throw new Error('down');
      };
      const result = await h.run();
      expect(result.summary).toMatchObject({
        removed: 1,
        deferred: 1,
        unreadBeforeRemoval: 1,
      });
      expect(result.error).toBe('removal_ceiling, not_read_before_removal');
    });
  },
);
