/**
 * What is recorded in shadow mode, then shadow mode goes off: one test a kind, saying what is carried out and what
 * never is (review of #123).
 */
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
import { createAdoption } from './adoption';
import { runLookerActivity } from './lookerActivity';
import { createDepartureCheck, runLookerSync } from './lookerSync';
import { createMembershipWriter } from './membershipWriter';
import { createNoticeWriter, sendNotices } from './notices';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });
const HOUR = 3_600_000;
const GROUP = 'looker-alpha-viewers@example.com';
const ID = `env-a:${GROUP}`;
const who = (n: number) => `user-00${n}@example.com`;

interface Setting {
  shadow: boolean;
  offboardDeparted?: boolean;
  seatCap?: number;
}

function config(s: Setting) {
  const r = readLookerCoreAdminConfig(
    {
      shadowMode: s.shadow,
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
      },
      sync: { offboardDeparted: s.offboardDeparted },
      inactivity: { enabled: true, shadowMode: false },
      tiers: {
        viewer: {
          inactivityPolicy: {
            warn1Days: 30,
            warn2Days: 45,
            reclaimDays: 60,
          },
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
            preApproved: true,
            seatCap: s.seatCap,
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
  'shadow mode on, then off, on %p',
  databaseId => {
    let knex: Knex;
    beforeAll(async () => {
      knex = await databases.init(databaseId);
      await migrateLatest(knex);
    });

    async function world() {
      for (const t of [
        LOOKER_TABLES.outbox,
        LOOKER_TABLES.memberships,
        LOOKER_TABLES.requests,
        LOOKER_TABLES.groups,
        LOOKER_TABLES.audit,
        LOOKER_TABLES.jobRuns,
        LOOKER_TABLES.drift,
        LOOKER_TABLES.sightings,
      ]) {
        await knex(t).del();
      }
      const store = new LookerStore(knex);
      const audit = createLookerAuditLog(knex);
      /** A process stopped in the middle of a call: Google was asked, the row written after the answer never is. */
      const process = { stops: false };
      const writerAudit = {
        ...audit,
        append: async (e: Parameters<typeof audit.append>[0]) => {
          if (process.stops && e.action === 'looker.membership.remove') {
            process.stops = false;
            throw new Error('the process stopped');
          }
          await audit.append(e);
        },
      };
      const groups = createSimulatedCloudIdentityGroupsClient({ [GROUP]: [] });
      const directory: Record<string, DirectoryActivity> = {};
      const activityOf = async (email: string) => directory[email] ?? 'active';
      const clock = { now: Date.now() };
      const now = () => new Date(clock.now);
      const send = jest.fn<
        ReturnType<NotificationProvider['send']>,
        Parameters<NotificationProvider['send']>
      >(async () => ({ status: 'sent', provider: 'test' }));
      /** Google itself, for a test that lets a write through and still answers an error. */
      const google = {
        add: groups.addMember.bind(groups),
        remove: groups.removeMember.bind(groups),
      };
      const add = jest.spyOn(groups, 'addMember');
      const remove = jest.spyOn(groups, 'removeMember');
      const logger = mockServices.logger.mock();
      const looker = {
        listUsers: async () => [],
        runSystemActivityQuery: async () => [],
        listRoles: async () => [],
        listRoleGroupIds: async () => [],
        listGroups: async () => [],
      };

      /** The plugin as configured. */
      async function started(s: Setting) {
        const cfg = config(s);
        await store.syncManagedGroups(cfg.governance.managedGroups);
        const service = new AccessService({
          store,
          config: cfg,
          logger,
          now,
          activityOf,
          stillUnused: async () => 'unused',
          departureStands: createDepartureCheck({
            store,
            config: cfg,
            activityOf,
            now,
          }),
          notify: createNoticeWriter(cfg, now),
          writer: createMembershipWriter({
            groupsClient: groups,
            audit: writerAudit,
            logger,
            shadowModeFor: () => cfg.shadowMode,
            getGroup: id => store.getGroup(id),
          }),
        });
        const sync = () =>
          runLookerSync({
            store,
            service,
            config: cfg,
            groupsClient: groups,
            lookerFor: () => looker,
            activityOf,
            logger,
            now,
          });
        /** A departure counts at the second reading. */
        const syncTwice = async () => {
          await sync();
          clock.now += 2 * HOUR;
          return sync();
        };
        const mails = () =>
          sendNotices({
            store,
            config: cfg,
            logger,
            now,
            provider: { id: 'test', send },
          });
        return { cfg, service, sync, syncTwice, mails };
      }

      const seat = async (n: number) => {
        await groups.addMember(GROUP, who(n));
        add.mockClear();
        return store.insertMembership({
          userEmail: who(n),
          groupId: ID,
          source: 'import',
          provisionedAt: new Date(clock.now - 200 * 24 * HOUR).toISOString(),
          activityReadAt: new Date(clock.now).toISOString(),
          status: 'active',
        });
      };
      const ask = (p: Awaited<ReturnType<typeof started>>, n: number) =>
        p.service.createRequest(who(n), {
          requestType: 'grant',
          groupId: ID,
          justification: 'Dashboards',
        });
      const members = async () =>
        (await groups.listMembers(GROUP)).map(m => m.email).sort();
      const removals = async () =>
        (await store.listRequests({})).filter(r => r.requestType === 'revoke');
      return {
        store,
        groups,
        directory,
        clock,
        send,
        add,
        remove,
        google,
        now,
        process,
        started,
        seat,
        ask,
        members,
        removals,
      };
    }

    it('gives an access asked and approved in shadow mode: it was asked for', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true });
      const asked = await w.ask(shadow, 1);
      expect([asked.status, w.add.mock.calls]).toEqual(['approved', []]);
      const live = await w.started({ shadow: false });
      await live.sync();
      expect(await w.members()).toEqual([who(1)]);
    });

    it('keeps in the waiting list who was put there in shadow mode', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true, seatCap: 1 });
      await w.seat(1);
      expect((await w.ask(shadow, 2)).status).toBe('queued');
      const live = await w.started({ shadow: false, seatCap: 1 });
      await live.sync();
      expect(await w.members()).toEqual([who(1)]);
    });

    it('carries out a removal a person asked for in shadow mode', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true });
      await w.seat(1);
      await shadow.service.createRequest(who(1), {
        requestType: 'revoke',
        groupId: ID,
        justification: 'Leaving the team',
      });
      expect(w.remove).not.toHaveBeenCalled();
      const live = await w.started({ shadow: false });
      await live.sync();
      expect(await w.members()).toEqual([]);
    });

    it('carries out a replacement asked for in shadow mode', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true });
      await w.seat(1);
      await shadow.service.replace(
        'admin@example.com',
        {
          groupId: ID,
          outgoingUserEmail: who(1),
          incomingUserEmail: who(2),
          reason: 'Team change',
        },
        { isAdmin: true },
      );
      expect(w.add).not.toHaveBeenCalled();
      const live = await w.started({ shadow: false });
      await live.sync();
      expect(await w.members()).toEqual([who(2)]);
    });

    it('files nothing for a departure seen in shadow mode: it only says it', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true });
      await w.seat(1);
      w.directory[who(1)] = 'inactive';
      const result = await shadow.syncTwice();
      expect(result.summary.offboarding).toMatchObject({
        removalsFiled: 0,
        wouldRemove: 1,
      });
      expect(await w.removals()).toEqual([]);
      w.directory[who(1)] = 'active';
      const live = await w.started({ shadow: false, offboardDeparted: false });
      await live.sync();
      expect(await w.members()).toEqual([who(1)]);
    });

    /** A removal as the former version filed it in shadow mode: waiting, with the write it held back audited. */
    async function filedInShadow(w: Awaited<ReturnType<typeof world>>) {
      await w.seat(1);
      const at = new Date(w.clock.now).toISOString();
      const r = await w.store.insertRequest({
        requestType: 'revoke',
        requesterEmail: 'system:looker-sync',
        targetEmail: who(1),
        groupId: ID,
        justification: 'The directory reports this account as inactive',
        status: 'approved',
        createdAt: at,
        decidedAt: at,
      });
      await w.store.setRemovalCause(r.id, 'departure');
      await w.store.appendAudit({
        actor: 'system:looker-sync',
        action: 'looker.membership.remove',
        target: who(1),
        dryRun: true,
        details: { groupId: ID, requestId: r.id },
      });
    }

    it.each([
      ['the person is active again', 'active' as const, false],
      ['departures are only reported', 'inactive' as const, false],
      ['the person is still gone, on one reading', 'inactive' as const, true],
    ])(
      'closes at the first run a departure filed in shadow mode, never written: %s',
      async (_, activity, offboardDeparted) => {
        const w = await world();
        await w.started({ shadow: true });
        await filedInShadow(w);
        w.directory[who(1)] = activity;
        const live = await w.started({ shadow: false, offboardDeparted });
        w.clock.now += HOUR;
        await live.sync();
        expect(w.remove).not.toHaveBeenCalled();
        expect(await w.members()).toEqual([who(1)]);
        expect((await w.removals())[0]).toMatchObject({
          status: 'rejected',
          decisionReason: 'DEPARTURE_NOT_CONFIRMED',
        });
        await live.mails();
        expect(w.send).not.toHaveBeenCalled();
      },
    );

    /** A departure confirmed while writes are on, whose write fails once. */
    async function waiting(w: Awaited<ReturnType<typeof world>>) {
      const live = await w.started({ shadow: false });
      await w.seat(1);
      w.directory[who(1)] = 'inactive';
      w.remove.mockRejectedValueOnce(new Error('down'));
      await live.syncTwice();
      expect((await w.removals())[0].status).toBe('approved');
      w.remove.mockClear();
      return live;
    }

    it('writes at the retry a departure that still stands', async () => {
      const w = await world();
      const live = await waiting(w);
      await live.sync();
      expect(await w.members()).toEqual([]);
    });

    it.each([
      ['the person is active again', { shadow: false }, 'active' as const],
      [
        'the setting was turned off',
        { shadow: false, offboardDeparted: false },
        'inactive' as const,
      ],
    ])(
      'closes at the retry a departure when %s',
      async (_, setting, activity) => {
        const w = await world();
        await waiting(w);
        w.directory[who(1)] = activity;
        await (await w.started(setting)).sync();
        expect(w.remove).not.toHaveBeenCalled();
        expect((await w.removals())[0].status).toBe('rejected');
        expect(await w.members()).toEqual([who(1)]);
      },
    );

    /** As `waiting`, but the write went through at Google before it answered an error. */
    async function landed(w: Awaited<ReturnType<typeof world>>) {
      const live = await w.started({ shadow: false });
      await w.seat(1);
      w.directory[who(1)] = 'inactive';
      w.remove.mockImplementationOnce(async (group, member) => {
        await w.google.remove(group, member);
        throw new Error('timeout');
      });
      await live.syncTwice();
      expect(await w.members()).toEqual([]);
      return live;
    }

    const toCheck = async (w: Awaited<ReturnType<typeof world>>) =>
      (await w.store.listJobRuns(20, 'looker-removals')).map(r => r.summary);

    it('puts back who is active again after a failed write had removed them', async () => {
      const w = await world();
      const live = await landed(w);
      w.directory[who(1)] = 'active';
      await live.sync();
      expect(await w.members()).toEqual([who(1)]);
      expect((await w.removals()).map(r => r.status)).toEqual(['rejected']);
      expect(await w.store.listSeats({})).toHaveLength(1);
    });

    it('puts back an active person our removal took out, though the process stopped before saying so', async () => {
      const w = await world();
      const live = await w.started({ shadow: false });
      await w.seat(1);
      w.directory[who(1)] = 'inactive';
      w.remove.mockImplementationOnce(async (group, member) => {
        await w.google.remove(group, member);
        w.process.stops = true;
        throw new Error('the process stopped');
      });
      await live.syncTwice();
      expect(
        await knex(LOOKER_TABLES.audit).where({
          action: 'looker.membership.remove',
        }),
      ).toEqual([]);
      w.directory[who(1)] = 'active';
      await live.sync();
      expect(await w.members()).toEqual([who(1)]);
      expect(await toCheck(w)).toEqual([]);
    });

    it('writes before a removal is sent, once, and never in shadow mode', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true });
      await w.seat(1);
      const leave = (p: typeof shadow) =>
        p.service.createRequest(who(1), {
          requestType: 'revoke',
          groupId: ID,
          justification: 'Leaving the team',
        });
      const rows = async () =>
        (
          await knex(LOOKER_TABLES.audit)
            .where('action', 'like', 'looker.membership.%')
            .orderBy('id')
        ).map(r => `${r.action} ${r.dry_run}`);
      await leave(shadow);
      expect(await rows()).toEqual(['looker.membership.remove true']);
      await (await w.started({ shadow: false })).sync();
      expect((await rows()).slice(1)).toEqual([
        'looker.membership.remove_sending false',
        'looker.membership.remove false',
      ]);
    });

    it('records the removal, and puts nobody back, when the directory still says they left (#124)', async () => {
      const w = await world();
      await landed(w);
      w.add.mockClear();
      // Departures only reported: the removal is closed, the person is gone all the same.
      await (
        await w.started({ shadow: false, offboardDeparted: false })
      ).sync();
      expect(w.add).not.toHaveBeenCalled();
      expect(await w.members()).toEqual([]);
      expect((await w.removals()).map(r => r.status)).toEqual(['revoked']);
      expect(await w.store.listSeats({})).toEqual([]);
      const audit = await knex(LOOKER_TABLES.audit).where({
        action: 'looker.request.revoke',
      });
      expect(audit).toHaveLength(1);
    });

    it('keeps the removal open while the directory gives no answer on who is out of the group', async () => {
      const w = await world();
      await landed(w);
      w.directory[who(1)] = 'unknown';
      await (
        await w.started({ shadow: false, offboardDeparted: false })
      ).sync();
      expect((await w.removals())[0].status).toBe('approved');
      expect(await w.members()).toEqual([]);
    });

    it('does not put back who was removed by hand, the plugin never having asked: it records and says it', async () => {
      const w = await world();
      const live = await w.started({ shadow: false });
      await w.seat(1);
      const at = new Date(w.clock.now).toISOString();
      const r = await w.store.insertRequest({
        requestType: 'revoke',
        requesterEmail: 'system:looker-sync',
        targetEmail: who(1),
        groupId: ID,
        justification: 'The directory reports this account as inactive',
        status: 'approved',
        createdAt: at,
        decidedAt: at,
      });
      await w.store.setRemovalCause(r.id, 'departure');
      await w.google.remove(GROUP, who(1));
      await live.sync();
      expect(w.add).not.toHaveBeenCalled();
      expect(await w.members()).toEqual([]);
      expect((await w.removals())[0].status).toBe('revoked');
      expect(await toCheck(w)).toEqual([
        {
          error: 'removals_to_check',
          count: 1,
          removals: [
            {
              account: who(1),
              group: ID,
              requestId: r.id,
              why: 'removed_by_other',
            },
          ],
        },
      ]);
    });

    it('says once a day, in one run, every removal it cannot close', async () => {
      const w = await world();
      const live = await w.started({ shadow: false });
      for (const n of [1, 2]) await w.seat(n);
      w.directory[who(1)] = 'inactive';
      w.directory[who(2)] = 'inactive';
      w.remove.mockRejectedValue(new Error('down'));
      await live.syncTwice();
      const shadow = await w.started({ shadow: true });
      await shadow.sync();
      await shadow.sync();
      const said = await toCheck(w);
      expect(said).toHaveLength(1);
      expect(said[0]).toMatchObject({ error: 'removals_to_check', count: 2 });
      expect(
        (said[0]!.removals as Array<{ account: string; why: string }>)
          .map(x => `${x.account} ${x.why}`)
          .sort(),
      ).toEqual([`${who(1)} held`, `${who(2)} held`]);
    });

    it('keeps the removal open and says it while shadow mode hides the group', async () => {
      const w = await world();
      await landed(w);
      w.directory[who(1)] = 'active';
      const shadow = await w.started({ shadow: true });
      await shadow.sync();
      await shadow.sync();
      expect((await w.removals())[0].status).toBe('approved');
      expect(await toCheck(w)).toEqual([
        expect.objectContaining({ error: 'removals_to_check', count: 1 }),
      ]);
      // Writes on again: the group is read, the account put back.
      await (await w.started({ shadow: false })).sync();
      expect(await w.members()).toEqual([who(1)]);
      expect((await w.removals())[0].status).toBe('rejected');
    });

    it('keeps the removal open while the group cannot be read', async () => {
      const w = await world();
      const live = await landed(w);
      w.directory[who(1)] = 'active';
      const list = jest
        .spyOn(w.groups, 'listMembers')
        .mockRejectedValue(new Error('down'));
      const lookup =
        'lookupMember' in w.groups
          ? jest
              .spyOn(w.groups, 'lookupMember')
              .mockRejectedValue(new Error('down'))
          : undefined;
      await live.sync();
      expect((await w.removals())[0].status).toBe('approved');
      list.mockRestore();
      lookup?.mockRestore();
      await live.sync();
      expect(await w.members()).toEqual([who(1)]);
    });

    it('holds on random failures, settings and directory answers: nobody out with a seat, nobody active removed', async () => {
      let seed = 5;
      const rand = (n: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
      };
      const wrong: string[] = [];
      for (let story = 0; story < 120; story += 1) {
        const w = await world();
        const people = [1, 2, 3];
        await w.started({ shadow: false });
        for (const n of people) await w.seat(n);
        /** A write that answers well, fails before Google, or fails after it went through. */
        const flaky =
          (write: typeof w.google.add, removal: boolean) =>
          async (group: string, member: string) => {
            if (removal && (w.directory[member] ?? 'active') !== 'inactive') {
              wrong.push(`story ${story}: ${member} removed while not gone`);
            }
            const how = rand(5);
            if (how === 0) throw new Error('down');
            await write(group, member);
            if (how === 1) throw new Error('timeout');
            if (how === 2 && removal) {
              w.process.stops = true;
              throw new Error('the process stopped');
            }
          };
        const add = flaky(w.google.add, false);
        w.add.mockImplementation((async (group: string, member: string) => {
          // Nothing but a put-back adds here: only for somebody the directory says active.
          if ((w.directory[member] ?? 'active') !== 'active') {
            wrong.push(`story ${story}: ${member} put back while not active`);
          }
          await add(group, member);
        }) as never);
        w.remove.mockImplementation(flaky(w.google.remove, true) as never);
        /** Nobody out of the group holds a seat, but while a removal of theirs is still open. */
        const check = async (at: string) => {
          const open = new Set(
            (await w.removals())
              .filter(r => r.status === 'approved')
              .map(r => r.targetEmail),
          );
          const members = new Set(await w.members());
          for (const seat of await w.store.listSeats({})) {
            if (!members.has(seat.userEmail) && !open.has(seat.userEmail)) {
              wrong.push(`story ${story} ${at}: ${seat.userEmail} out`);
            }
          }
        };
        const byHand = new Set<string>();
        for (let step = 0; step < 12; step += 1) {
          for (const n of people) {
            const change = rand(5);
            if (change === 0) w.directory[who(n)] = 'inactive';
            if (change === 1) w.directory[who(n)] = 'active';
            if (change === 2) w.directory[who(n)] = 'unknown';
          }
          // Somebody takes an account out at Google by hand, while its removal is open.
          for (const r of await w.removals()) {
            if (r.status === 'approved' && rand(6) === 0) {
              if (!(await w.members()).includes(r.targetEmail)) continue;
              await w.google.remove(GROUP, r.targetEmail);
              byHand.add(r.targetEmail);
            }
          }
          const p = await w.started({
            shadow: rand(5) === 0,
            offboardDeparted: rand(5) !== 0,
          });
          w.clock.now += rand(4) * HOUR;
          await p.sync();
          await check(`step ${step}`);
        }
        // Everything answers again, writes on: whatever was left open ends.
        w.add.mockImplementation(w.google.add as never);
        w.remove.mockImplementation(w.google.remove as never);
        for (const n of people) w.directory[who(n)] = 'active';
        const settled = await w.started({ shadow: false });
        await settled.sync();
        await settled.sync();
        const left = (await w.removals()).filter(r => r.status === 'approved');
        if (left.length) wrong.push(`story ${story}: left open`);
        const runs = await w.store.listJobRuns(50, 'looker-removals');
        for (const run of runs) {
          const listed = run.summary?.removals as Array<{
            account: string;
            why: string;
          }>;
          // Never said of somebody else: the plugin knows what it sent, even when it stopped just after.
          for (const x of listed) {
            if (x.why === 'removed_by_other' && !byHand.has(x.account)) {
              wrong.push(
                `story ${story}: ${x.account} said removed by another`,
              );
            }
          }
          if (run.summary?.count !== listed.length) {
            wrong.push(`story ${story}: a count that is not its list`);
          }
        }
        await check('settled');
      }
      expect(wrong.slice(0, 8)).toEqual([]);
    }, 300_000);

    it('leaves a departure waiting while the directory cannot answer', async () => {
      const w = await world();
      const live = await waiting(w);
      w.directory[who(1)] = 'unknown';
      await live.sync();
      expect(w.remove).not.toHaveBeenCalled();
      expect((await w.removals())[0].status).toBe('approved');
    });

    it('warns and removes nobody for what the inactivity saw in shadow mode', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true, seatCap: 1 });
      await w.seat(1);
      await w.ask(shadow, 2);
      const run = () =>
        runLookerActivity({
          store: w.store,
          service: shadow.service,
          config: shadow.cfg,
          activityOf: async () => 'active',
          lookerFor: () => 'not_configured',
          audit: createLookerAuditLog(knex),
          notifications: { id: 'test', send: w.send },
          logger: mockServices.logger.mock(),
          now: () => new Date(w.clock.now),
        });
      expect((await run()).summary).toMatchObject({ wouldWarn: 1 });
      const [seat] = await w.store.listSeats({});
      expect(seat.warn2SentAt).toBeUndefined();
      const live = await w.started({ shadow: false, seatCap: 1 });
      await live.sync();
      expect(w.send).not.toHaveBeenCalled();
      expect(await w.members()).toEqual([who(1)]);
    });

    it('writes nothing for the seats imported in shadow mode', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true });
      await w.groups.addMember(GROUP, who(1));
      w.add.mockClear();
      const adoption = createAdoption({
        store: w.store,
        config: shadow.cfg,
        groupsClient: w.groups,
        activitiesOf: async emails =>
          new Map(emails.map(e => [e, 'active' as const])),
        knex,
        logger: mockServices.logger.mock(),
      });
      const { digest } = await adoption.preview({});
      expect(
        await adoption.confirm('admin@example.com', { digest }),
      ).toMatchObject({ imported: 1 });
      const live = await w.started({ shadow: false });
      await live.syncTwice();
      expect([w.add.mock.calls, w.remove.mock.calls]).toEqual([[], []]);
    });

    it('sends later no e-mail of what happened in shadow mode', async () => {
      const w = await world();
      const shadow = await w.started({ shadow: true, seatCap: 1 });
      await w.ask(shadow, 1);
      await w.ask(shadow, 2);
      await shadow.mails();
      const live = await w.started({ shadow: false, seatCap: 1 });
      await live.mails();
      expect(w.send).not.toHaveBeenCalled();
    });
  },
);
