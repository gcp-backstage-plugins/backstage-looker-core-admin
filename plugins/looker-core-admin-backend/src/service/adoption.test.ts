import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import {
  createSimulatedCloudIdentityGroupsClient,
  withAdvisoryLock,
  type CloudIdentityGroupsClient,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  evaluateInactivity,
  readLookerCoreAdminConfig,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { Knex } from 'knex';
import { LookerStore } from '../database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from '../database/migrations';
import type { DirectoryActivity } from './AccessService';
import { ADOPTION_JOB, createAdoption, LIST_KEPT_MS } from './adoption';
import { jobLock } from './jobs';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });
const DAY = 86_400_000;
const NOW = Date.parse('2026-06-01T06:00:00.000Z');
const VIEWERS = 'looker-alpha-viewers@example.com';
const DEVELOPERS = 'looker-alpha-developers@example.com';
const VIEW = `env-a:${VIEWERS}`;
const DEV = `env-a:${DEVELOPERS}`;
const ADMIN = 'admin@example.com';
const who = (n: number) => `user-00${n}@example.com`;

function config(shadowMode = false) {
  const r = readLookerCoreAdminConfig(
    {
      shadowMode,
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
      tiers: { viewer: { globalSeatCap: 10 }, developer: {} },
      governance: {
        defaultApprovers: ['approver@example.com'],
        allowedUserEmailDomains: ['example.com'],
        managedGroups: [
          {
            env: 'env-a',
            domain: 'domain-alpha',
            roleTier: 'viewer',
            groupEmail: VIEWERS,
            seatCap: 1,
          },
          {
            env: 'env-a',
            domain: 'domain-alpha',
            roleTier: 'developer',
            groupEmail: DEVELOPERS,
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
  'taking over who already has access, on %p (#112)',
  databaseId => {
    let knex: Knex;
    beforeAll(async () => {
      knex = await databases.init(databaseId);
      await migrateLatest(knex);
    });

    async function setup(shadowMode = false) {
      for (const t of [
        LOOKER_TABLES.outbox,
        LOOKER_TABLES.memberships,
        LOOKER_TABLES.requests,
        LOOKER_TABLES.groups,
        LOOKER_TABLES.audit,
        LOOKER_TABLES.jobRuns,
      ]) {
        await knex(t).del();
      }
      const cfg = config(shadowMode);
      const store = new LookerStore(knex);
      await store.syncManagedGroups(cfg.governance.managedGroups);
      const groups = createSimulatedCloudIdentityGroupsClient({
        [VIEWERS]: [],
        [DEVELOPERS]: [],
      });
      for (const n of [1, 2]) await groups.addMember(VIEWERS, who(n));
      await groups.addMember(DEVELOPERS, who(1));
      /** What Google answers, beside the plain members: a test adds the odd ones. */
      const extra: Record<string, unknown[]> = {};
      const down = new Set<string>();
      const writes = jest.fn();
      const client: Pick<CloudIdentityGroupsClient, 'listMembers'> = {
        listMembers: async group => {
          if (down.has(group)) throw new Error('down');
          return [
            ...(await groups.listMembers(group)),
            ...((extra[group] ?? []) as []),
          ];
        },
      };
      const accounts: Record<string, DirectoryActivity> = {};
      /** How many accounts each call of the directory asked about. */
      const batches: number[] = [];
      const adoption = createAdoption({
        store,
        config: cfg,
        groupsClient: client,
        activitiesOf: async emails => {
          batches.push(emails.length);
          return new Map(emails.map(e => [e, accounts[e] ?? 'active']));
        },
        knex,
        logger: mockServices.logger.mock(),
        now: () => new Date(NOW),
      });
      const seats = async () =>
        (await store.listSeats({}))
          .map(s => `${s.groupId} ${s.userEmail}`)
          .sort();
      const confirm = async (exclude?: string[]) => {
        const { digest } = await adoption.preview({});
        return adoption.confirm(ADMIN, { digest, exclude });
      };
      return {
        adoption,
        store,
        groups,
        extra,
        down,
        accounts,
        seats,
        confirm,
        writes,
        batches,
      };
    }

    it('lists who has no seat, against the caps, and changes nothing', async () => {
      const h = await setup();
      const preview = await h.adoption.preview({});
      expect(preview.members).toEqual([
        { groupId: DEV, email: who(1) },
        { groupId: VIEW, email: who(1) },
        { groupId: VIEW, email: who(2) },
      ]);
      expect(preview.severalGroups).toEqual([
        { email: who(1), groupIds: [DEV, VIEW] },
      ]);
      expect(preview.groups).toContainEqual({
        id: VIEW,
        cap: 1,
        held: 0,
        toImport: 2,
        over: 1,
      });
      expect(preview.tiers).toContainEqual({
        id: 'viewer',
        cap: 10,
        held: 0,
        toImport: 2,
        over: 0,
      });
      expect(await h.seats()).toEqual([]);
    });

    it('lists apart, and gives no seat to, who is not a person of the organisation', async () => {
      const h = await setup();
      const odd = (email: string, type = 'USER') => ({
        email,
        type,
        roles: ['MEMBER'],
      });
      h.extra[VIEWERS] = [
        odd('nested@example.com', 'GROUP'),
        odd('robot@example.com', 'SERVICE_ACCOUNT'),
        odd('<service-account>@<gcp-project-id>.iam.gserviceaccount.com'),
        odd('partner@partner.test'),
        odd('gone@example.com'),
        odd('nobody@example.com'),
      ];
      h.accounts['gone@example.com'] = 'inactive';
      h.accounts['nobody@example.com'] = 'unknown';
      const preview = await h.adoption.preview({ tier: 'viewer' });
      expect(preview.members.map(m => m.email)).toEqual([who(1), who(2)]);
      expect(
        Object.fromEntries(preview.leftOut.map(m => [m.email, m.reason])),
      ).toEqual({
        'nested@example.com': 'nested_group',
        'robot@example.com': 'service_account',
        '<service-account>@<gcp-project-id>.iam.gserviceaccount.com':
          'service_account',
        'partner@partner.test': 'external_domain',
        'gone@example.com': 'inactive_in_directory',
        'nobody@example.com': 'unknown_to_directory',
      });
      await h.confirm();
      expect((await h.seats()).filter(s => s.includes('gone'))).toEqual([]);
      expect(await h.seats()).toHaveLength(3);
    });

    it('leaves to its request who has one open', async () => {
      const h = await setup();
      await h.store.insertRequest({
        requestType: 'grant',
        requesterEmail: who(2),
        targetEmail: who(2),
        groupId: VIEW,
        justification: 'Dashboards',
        status: 'queued',
        createdAt: new Date(NOW).toISOString(),
      });
      const preview = await h.adoption.preview({ env: 'env-a' });
      expect(preview.leftOut).toContainEqual({
        groupId: VIEW,
        email: who(2),
        reason: 'request_open',
      });
    });

    it.each([false, true])(
      'gives each the seat of today, writes nothing elsewhere, audited (shadow mode: %s)',
      async shadowMode => {
        const h = await setup(shadowMode);
        const add = jest.spyOn(h.groups, 'addMember');
        const remove = jest.spyOn(h.groups, 'removeMember');
        expect(await h.confirm()).toMatchObject({
          changed: false,
          imported: 3,
        });
        const seats = await h.store.listSeats({});
        for (const seat of seats) {
          expect(seat).toMatchObject({
            source: 'import',
            status: 'active',
            provisionedAt: new Date(NOW).toISOString(),
          });
        }
        expect(add).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(await knex(LOOKER_TABLES.outbox)).toEqual([]);
        expect(await knex(LOOKER_TABLES.requests)).toEqual([]);
        const audit = await knex(LOOKER_TABLES.audit).where({
          action: 'looker.seat.import',
        });
        expect(audit).toHaveLength(3);
        expect(audit[0].actor).toBe(ADMIN);
        // Long unused before the import: nothing is said the day after.
        const [seat] = seats;
        expect(
          evaluateInactivity(
            {
              ...seat,
              lastLoginAt: new Date(NOW - 400 * DAY).toISOString(),
              departed: false,
            },
            { graceDays: 0, warn1Days: 30, warn2Days: 45, reclaimDays: 60 },
            NOW + DAY,
          ).action,
        ).toBe('none');
      },
    );

    it('imports nothing when the list is no longer the one confirmed, and shows it again', async () => {
      const h = await setup();
      const { digest } = await h.adoption.preview({});
      await h.groups.addMember(VIEWERS, who(3));
      const result = await h.adoption.confirm(ADMIN, { digest });
      expect(result).toMatchObject({ changed: true });
      expect((result as any).preview.members).toHaveLength(4);
      expect(await h.seats()).toEqual([]);
    });

    it('doubles nothing when run again', async () => {
      const h = await setup();
      const { digest } = await h.adoption.preview({});
      const [a, b] = await Promise.all([
        h.adoption.confirm(ADMIN, { digest }),
        h.adoption.confirm(ADMIN, { digest }),
      ]);
      expect([a.changed, b.changed].sort()).toEqual([false, true]);
      expect(await h.seats()).toHaveLength(3);
      expect((await h.adoption.preview({})).members).toEqual([]);
      expect(await h.confirm()).toMatchObject({ imported: 0 });
      expect(await h.seats()).toHaveLength(3);
    });

    it('leaves out the accounts the administrator names', async () => {
      const h = await setup();
      expect(await h.confirm([who(1).toUpperCase()])).toMatchObject({
        imported: 1,
      });
      expect(await h.seats()).toEqual([`${VIEW} ${who(2)}`]);
    });

    it('says which group could not be read, and imports the others', async () => {
      const h = await setup();
      h.down.add(DEVELOPERS);
      expect((await h.adoption.preview({})).unreadGroups).toEqual([DEV]);
      expect(await h.confirm()).toMatchObject({ imported: 2 });
    });

    it('undoes an import, but not what was requested or is being warned', async () => {
      const h = await setup();
      await h.confirm();
      const warned = (await h.store.getSeat(VIEW, who(2)))!;
      await h.store.updateMembership(warned.id, {
        warn1SentAt: new Date(NOW).toISOString(),
        status: 'idle_warned',
      });
      await h.store.insertMembership({
        userEmail: who(3),
        groupId: VIEW,
        source: 'portal',
        provisionedAt: new Date(NOW).toISOString(),
        status: 'active',
      });
      expect(await h.adoption.undo(ADMIN, {})).toEqual({
        removed: 2,
        kept: [{ groupId: VIEW, email: who(2), reason: 'warned' }],
      });
      expect(await h.seats()).toEqual([
        `${VIEW} ${who(2)}`,
        `${VIEW} ${who(3)}`,
      ]);
      expect(
        await knex(LOOKER_TABLES.audit).where({
          action: 'looker.seat.import_undone',
        }),
      ).toHaveLength(2);
    });

    it('asks the directory in groups, not one account at a time', async () => {
      const h = await setup();
      h.extra[VIEWERS] = Array.from({ length: 450 }, (_, n) => ({
        email: `member-${n}@example.com`,
        type: 'USER',
        roles: ['MEMBER'],
      }));
      expect((await h.adoption.preview({})).members).toHaveLength(453);
      expect(h.batches).toEqual([100, 100, 100, 100, 52]);
    });

    it('prepares and imports in the background, and says where it stands', async () => {
      const h = await setup();
      expect(await h.adoption.state()).toEqual({ state: 'none' });
      await (
        await h.adoption.prepare(ADMIN, {})
      ).done;
      const prepared = await h.adoption.state();
      expect(prepared).toMatchObject({ state: 'prepared', by: ADMIN });
      expect(prepared.preview!.members).toHaveLength(3);
      const run = await h.adoption.requestImport(ADMIN, {
        digest: prepared.preview!.digest,
        exclude: [who(2), 'typo@example.com'],
      });
      await run.done;
      expect(await h.adoption.state()).toMatchObject({
        state: 'done',
        imported: 2,
        unmatched: ['typo@example.com'],
      });
      // Another administrator, on the list read before: told, and nothing more is imported.
      await expect(
        h.adoption.requestImport('other-admin@example.com', {
          digest: prepared.preview!.digest,
        }),
      ).rejects.toMatchObject({ code: 'ALREADY_IMPORTED' });
      expect(await h.seats()).toHaveLength(2);
    });

    it('refuses an import of a list that is not the one prepared, and shows the new one when it changed', async () => {
      const h = await setup();
      await expect(
        h.adoption.requestImport(ADMIN, { digest: 'a'.repeat(64) }),
      ).rejects.toMatchObject({ code: 'LIST_CHANGED' });
      await (
        await h.adoption.prepare(ADMIN, {})
      ).done;
      const { digest } = (await h.adoption.state()).preview!;
      await h.groups.addMember(VIEWERS, who(3));
      await (
        await h.adoption.requestImport(ADMIN, { digest })
      ).done;
      const again = await h.adoption.state();
      expect(again).toMatchObject({ state: 'prepared', changed: true });
      expect(again.preview!.members).toHaveLength(4);
      expect(await h.seats()).toEqual([]);
    });

    it('keeps the names of one list only, and says when a run failed', async () => {
      const h = await setup();
      await (
        await h.adoption.prepare(ADMIN, {})
      ).done;
      jest
        .spyOn(h.store, 'listGroups')
        .mockRejectedValueOnce(new Error('down'));
      await (
        await h.adoption.prepare(ADMIN, {})
      ).done;
      expect(await h.adoption.state()).toMatchObject({ state: 'failed' });
      expect(JSON.stringify(await h.store.listJobRuns())).not.toContain(who(1));
    });

    it('offers to start again as soon as a run died with its process, not one that holds its lock', async () => {
      const h = await setup();
      const id = await h.store.startJobRun(ADOPTION_JOB, 'manual', ADMIN);
      const started = (ms: number) =>
        knex(LOOKER_TABLES.jobRuns)
          .where({ id })
          .update({ started_at: new Date(NOW - ms) });
      // Just started: it may not hold its lock yet.
      await started(1_000);
      expect(await h.adoption.state()).toMatchObject({ state: 'running' });
      await started(2 * 60_000);
      await withAdvisoryLock(knex, jobLock(ADOPTION_JOB), async () => {
        expect(await h.adoption.state()).toMatchObject({ state: 'running' });
      });
      expect(await h.adoption.state()).toMatchObject({
        state: 'failed',
        error: 'interrupted',
      });
    });

    it('keeps the list and its names for a day', async () => {
      const h = await setup();
      await (
        await h.adoption.prepare(ADMIN, {})
      ).done;
      const finished = (hours: number) =>
        knex(LOOKER_TABLES.jobRuns).update({
          finished_at: new Date(NOW - hours * 3_600_000),
        });
      await finished(23);
      await h.store.forgetRunLists(ADOPTION_JOB, new Date(NOW - LIST_KEPT_MS));
      expect(await h.adoption.state()).toMatchObject({ state: 'prepared' });
      await finished(25);
      expect(await h.adoption.state()).toEqual({ state: 'none' });
      await h.store.forgetRunLists(ADOPTION_JOB, new Date(NOW - LIST_KEPT_MS));
      expect(JSON.stringify(await h.store.listJobRuns())).not.toContain(who(1));
    });

    it('no longer says seats are recorded once the import is undone', async () => {
      const h = await setup();
      await (
        await h.adoption.prepare(ADMIN, {})
      ).done;
      const { digest } = (await h.adoption.state()).preview!;
      await (
        await h.adoption.requestImport(ADMIN, { digest })
      ).done;
      expect(await h.adoption.state()).toMatchObject({ state: 'done' });
      await h.adoption.undo(ADMIN, {});
      expect(await h.adoption.state()).toEqual({ state: 'none' });
    });
  },
);
