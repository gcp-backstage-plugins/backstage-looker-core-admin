import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import {
  createSimulatedCloudIdentityGroupsClient,
  type NotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { readLookerCoreAdminConfig } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { Knex } from 'knex';
import { createLookerAuditLog } from '../database/auditLog';
import { LookerStore } from '../database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from '../database/migrations';
import { AccessService, type DirectoryActivity } from './AccessService';
import { removalDate, runLookerActivity } from './lookerActivity';
import { createMembershipWriter } from './membershipWriter';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });
const DAY = 86_400_000;
const NOW = Date.parse('2026-06-01T06:00:00.000Z');
const GROUP = 'looker-alpha-viewers@example.com';
const ID = `env-a:${GROUP}`;
const MANAGER = 'manager@example.com';
const who = (n: number) => `user-${String(n).padStart(3, '0')}@example.com`;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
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
        },
      ],
      providers: {
        cloudIdentity: { mode: 'google' },
        directory: { mode: 'gcp-core' },
      },
      inactivity: {
        enabled: o.enabled ?? true,
        exceptions: o.exceptions,
        reclaimNeverSignedIn: o.reclaimNeverSignedIn,
        maxReclaimShare: o.maxReclaimShare ?? 1,
      },
      tiers: {
        viewer: { displayName: 'Viewer', inactivityPolicy: POLICY },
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

    async function setup(o: Opts = {}) {
      for (const t of [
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
      const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
      const logger = mockServices.logger.mock();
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
        config: cfg,
        logger,
        now,
        activityOf,
        writer: createMembershipWriter({
          groupsClient: groups,
          audit: createLookerAuditLog(knex),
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
        await groups.addMember(GROUP, who(n));
        return store.insertMembership({
          userEmail: who(n),
          groupId: ID,
          source: 'portal',
          provisionedAt: ago(200),
          ...(idle === undefined ? {} : { lastLoginAt: ago(idle) }),
          activityReadAt: ago(0),
          status: 'active',
          ...extra,
        });
      };
      const run = () =>
        runLookerActivity({
          store,
          service,
          config: cfg,
          activityOf,
          notifications: { id: 'test', send },
          writesRefused: o.writesRefused,
          link: 'https://backstage.example.com/looker-core',
          logger,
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
      return {
        store,
        service,
        seat,
        run,
        later,
        members,
        mails,
        send,
        logger,
        accounts,
      };
    }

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
      expect(h.mails().slice(1)).toEqual([
        `${who(1)} Your Looker access may be removed on or after 2026-06-26`,
        `${MANAGER} A Looker seat of your team may be removed on or after 2026-06-26`,
      ]);
      await h.later(14);
      expect((await h.run()).summary).toMatchObject({ removed: 0 });
      await h.later(1);
      h.send.mockClear();
      expect((await h.run()).summary).toMatchObject({ removed: 1 });
      expect(await h.members()).toEqual([who(2)]);
      expect(h.mails()).toEqual([
        `${who(1)} Your Looker access was removed`,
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
      const warned = { warn2SentAt: ago(30), status: 'idle_warned' };
      await h.seat(1, 90, { ...warned, activityReadAt: undefined });
      await h.seat(2, 90, { ...warned, activityReadAt: ago(3) });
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

    it('leaves alone exceptions, who was never seen, and seats in grace', async () => {
      const h = await setup({ exceptions: [who(1).toUpperCase()] });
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
        await h.seat(1, 90, { warn2SentAt: ago(30), status: 'idle_warned' });
        h.accounts[who(1)] = answer;
        expect((await h.run()).summary).toMatchObject({
          unconfirmed: 1,
          removed: 0,
        });
        expect(await h.members()).toEqual([who(1)]);
      },
    );

    it('does nothing at all over the ceiling, and fails the run', async () => {
      const h = await setup({ maxReclaimShare: 0.1 });
      const warned = { warn2SentAt: ago(30), status: 'idle_warned' };
      await h.seat(1, 90, warned);
      await h.seat(2, 90, warned);
      await h.seat(3, 35);
      const result = await h.run();
      expect(result.error).toBe('removal_ceiling');
      expect(await h.members()).toHaveLength(3);
      expect(h.send).not.toHaveBeenCalled();
    });

    it.each([{ shadowMode: true }, { writesRefused: true }])(
      'only says what it would do with %o',
      async o => {
        const h = await setup(o);
        await h.seat(1, 35);
        await h.seat(2, 90, { warn2SentAt: ago(30), status: 'idle_warned' });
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
      await h.seat(1, 90, { warn2SentAt: ago(30), status: 'idle_warned' });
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
  },
);
