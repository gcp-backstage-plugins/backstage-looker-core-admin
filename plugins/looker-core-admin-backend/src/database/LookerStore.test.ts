import { TestDatabases } from '@backstage/backend-test-utils';
import type { Knex } from 'knex';
import { createDatabaseTelemetryRecorder } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  LOOKER_TABLES,
  migrateDown,
  migrateLatest,
  migrateUp,
} from './migrations';
import { ConflictError, LookerStore } from './LookerStore';
import { createLookerAuditLog } from './auditLog';

jest.setTimeout(60_000);

const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

const group = {
  id: 'env-a:looker-alpha-viewers@example.com',
  env: 'env-a',
  domain: 'domain-alpha',
  roleTier: 'viewer',
  groupEmail: 'looker-alpha-viewers@example.com',
  preApproved: true,
  seatCap: 2,
  active: true,
};

const newRequest = (overrides: Record<string, unknown> = {}) => ({
  requestType: 'grant' as const,
  requesterEmail: 'user-001@example.com',
  targetEmail: 'user-001@example.com',
  groupId: group.id,
  justification: 'Quarterly dashboards',
  status: 'pending_approval' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

describe.each(databases.eachSupportedId())('LookerStore on %p', databaseId => {
  let knex: Knex;

  beforeAll(async () => {
    knex = await databases.init(databaseId);
  });

  describe('migrations', () => {
    it('apply on an empty database, and a second run is a no-op', async () => {
      const first = await migrateLatest(knex);
      expect(first.length).toBeGreaterThan(0);
      for (const table of Object.values(LOOKER_TABLES)) {
        expect(await knex.schema.hasTable(table)).toBe(true);
      }
      expect(await migrateLatest(knex)).toEqual([]);
    });

    it('create the audit table with the suite columns plus group_id', async () => {
      const info = await knex(LOOKER_TABLES.audit).columnInfo();
      expect(Object.keys(info).sort()).toEqual(
        [
          'id',
          'occurred_at',
          'actor',
          'action',
          'target',
          'reason',
          'ticket_ref',
          'dry_run',
          'details_json',
          'group_id',
        ].sort(),
      );
    });

    it('add the queue entry time, backfilled from the creation time for requests already queued (#38)', async () => {
      await migrateDown(knex);
      await migrateUp(knex); // the initial migration only
      await knex(LOOKER_TABLES.groups).insert({
        id: group.id,
        env: group.env,
        domain: group.domain,
        role_tier: group.roleTier,
        group_email: group.groupEmail,
      });
      const row = (id: string, status: string, day: number) => ({
        id,
        request_type: 'grant',
        requester_email: 'user-001@example.com',
        target_email: 'user-001@example.com',
        group_id: group.id,
        status,
        created_at: `2026-01-0${day}T00:00:00.000Z`,
      });
      await knex(LOOKER_TABLES.requests).insert([
        row('00000000-0000-4000-8000-000000000001', 'queued', 1),
        row('00000000-0000-4000-8000-000000000002', 'pending_approval', 2),
      ]);
      await migrateLatest(knex);
      const rows = await knex(LOOKER_TABLES.requests)
        .select('status', 'queued_at')
        .orderBy('id');
      expect(
        rows.map(r => [
          r.status,
          r.queued_at ? new Date(r.queued_at).toISOString() : null,
        ]),
      ).toEqual([
        ['queued', '2026-01-01T00:00:00.000Z'],
        ['pending_approval', null],
      ]);
      await knex(LOOKER_TABLES.requests).del();
      await knex(LOOKER_TABLES.groups).del();
    });

    it('go down and up again', async () => {
      await migrateDown(knex);
      expect(await knex.schema.hasTable(LOOKER_TABLES.requests)).toBe(false);
      await migrateLatest(knex);
      expect(await knex.schema.hasTable(LOOKER_TABLES.requests)).toBe(true);
    });
  });

  describe('store', () => {
    let store: LookerStore;

    beforeEach(async () => {
      await migrateLatest(knex);
      for (const table of [
        LOOKER_TABLES.memberships,
        LOOKER_TABLES.requests,
        LOOKER_TABLES.groups,
        LOOKER_TABLES.drift,
        LOOKER_TABLES.jobRuns,
      ]) {
        await knex(table).del();
      }
      store = new LookerStore(knex);
      await store.syncManagedGroups([group]);
    });

    it('syncs the registry from configuration and deactivates groups removed from it', async () => {
      expect(await store.listGroups({})).toEqual([
        expect.objectContaining(group),
      ]);
      await store.syncManagedGroups([]);
      expect(await store.getGroup(group.id)).toEqual(
        expect.objectContaining({ id: group.id, active: false }),
      );
      expect(await store.listGroups({ activeOnly: true })).toEqual([]);
    });

    it('stores and reads a request with lowercased e-mails', async () => {
      const created = await store.insertRequest(
        newRequest({ targetEmail: 'User-002@Example.com' }),
      );
      expect(created.id).toMatch(/[0-9a-f-]{36}/);
      expect(await store.getRequest(created.id)).toEqual(
        expect.objectContaining({
          targetEmail: 'user-002@example.com',
          status: 'pending_approval',
          createdAt: '2026-01-01T00:00:00.000Z',
        }),
      );
    });

    it('stores who decided lowercased, and forgets them when told to', async () => {
      const r = await store.insertRequest(newRequest());
      const decided = await store.transitionRequest(
        r.id,
        ['pending_approval'],
        {
          status: 'queued',
          approverEmail: 'Approver-1@Example.com',
        },
      );
      expect(decided.approverEmail).toBe('approver-1@example.com');
      const gone = await store.transitionRequest(r.id, ['queued'], {
        status: 'withdrawn',
        approverEmail: null,
      });
      expect(gone.approverEmail).toBeUndefined();
    });

    it('lets exactly one of two concurrent transitions win; the other gets a conflict', async () => {
      const r = await store.insertRequest(newRequest());
      const attempt = (approver: string) =>
        store.transitionRequest(r.id, ['pending_approval'], {
          status: 'approved',
          approverEmail: approver,
          decidedAt: '2026-01-02T00:00:00.000Z',
        });
      const results = await Promise.allSettled([
        attempt('approver-1@example.com'),
        attempt('approver-2@example.com'),
      ]);
      expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter(x => x.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        ConflictError,
      );
    });

    it('lists requests by status and by people, oldest first', async () => {
      await store.insertRequest(
        newRequest({ status: 'queued', createdAt: '2026-01-03T00:00:00.000Z' }),
      );
      await store.insertRequest(
        newRequest({
          status: 'queued',
          targetEmail: 'user-002@example.com',
          requesterEmail: 'user-002@example.com',
          createdAt: '2026-01-02T00:00:00.000Z',
        }),
      );
      const queued = await store.listRequests({ statuses: ['queued'] });
      expect(queued.map(q => q.createdAt)).toEqual([
        '2026-01-02T00:00:00.000Z',
        '2026-01-03T00:00:00.000Z',
      ]);
      expect(
        await store.listRequests({ involving: 'user-002@example.com' }),
      ).toHaveLength(1);
    });

    it('keeps one active seat per user and group', async () => {
      await store.insertMembership({
        userEmail: 'user-001@example.com',
        groupId: group.id,
        source: 'portal',
        status: 'active',
        provisionedAt: '2026-01-01T00:00:00.000Z',
      });
      await expect(
        store.insertMembership({
          userEmail: 'USER-001@example.com',
          groupId: group.id,
          source: 'portal',
          status: 'active',
          provisionedAt: '2026-01-02T00:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictError);
      const seat = await store.getSeat(group.id, 'user-001@example.com');
      await store.updateMembership(seat!.id, { status: 'reclaimed' });
      expect(
        await store.getSeat(group.id, 'user-001@example.com'),
      ).toBeUndefined();
      expect(await store.listSeats({ groupId: group.id })).toEqual([]);
    });

    it('commits a transaction as a whole or not at all', async () => {
      await expect(
        store.transaction(async tx => {
          await tx.insertRequest(newRequest());
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await store.listRequests({})).toEqual([]);
    });

    it('serialises work on one group through a transaction lock', async () => {
      const order: string[] = [];
      let release!: () => void;
      const held = new Promise<void>(r => {
        release = r;
      });
      const first = store.transaction(async tx => {
        await tx.lockGroup(group.id);
        order.push('first locked');
        await held;
        order.push('first done');
      });
      await new Promise(r => setTimeout(r, 100));
      const second = store.transaction(async tx => {
        await tx.lockGroup(group.id);
        order.push('second locked');
      });
      await new Promise(r => setTimeout(r, 200));
      order.push('releasing');
      release();
      await Promise.all([first, second]);
      expect(order).toEqual([
        'first locked',
        'releasing',
        'first done',
        'second locked',
      ]);
    });

    it('records job runs', async () => {
      const id = await store.startJobRun(
        'looker-sync',
        'manual',
        'user-001@example.com',
      );
      await store.finishJobRun(id, 'succeeded', { groups: 1 });
      expect(await store.getJobRun(id)).toEqual(
        expect.objectContaining({
          job: 'looker-sync',
          trigger: 'manual',
          outcome: 'succeeded',
          summary: { groups: 1 },
        }),
      );
    });

    it('opens, refreshes and resolves drift findings', async () => {
      await store.applyFindingsPlan(
        'env-a',
        {
          toOpen: [
            {
              key: 'env-a|unmanaged_looker_user|user-009@example.com',
              env: 'env-a',
              type: 'unmanaged_looker_user',
              subjectEmail: 'user-009@example.com',
              details: { tier: 'developer' },
            },
          ],
          toRefresh: [],
          toResolve: [],
        },
        '2026-01-01T00:00:00.000Z',
      );
      const open = await store.listOpenFindings('env-a');
      expect(open).toEqual([
        expect.objectContaining({
          key: 'env-a|unmanaged_looker_user|user-009@example.com',
          firstSeenAt: '2026-01-01T00:00:00.000Z',
        }),
      ]);
      await store.applyFindingsPlan(
        'env-a',
        { toOpen: [], toRefresh: [], toResolve: [open[0].key] },
        '2026-01-02T00:00:00.000Z',
      );
      expect(await store.listOpenFindings('env-a')).toEqual([]);
    });
  });

  describe('audit log', () => {
    beforeEach(async () => {
      await migrateLatest(knex);
      await knex(LOOKER_TABLES.audit).del();
    });

    it('appends rows with group_id, lists them, and has no update or delete path', async () => {
      const audit = createLookerAuditLog(knex);
      await audit.append({
        actor: 'user-001@example.com',
        action: 'looker.request.create',
        target: 'user-001@example.com',
        dryRun: false,
        details: { groupId: 'env-a:g@example.com', status: 'queued' },
      });
      const rows = await knex(LOOKER_TABLES.audit).select('group_id');
      expect(rows).toEqual([{ group_id: 'env-a:g@example.com' }]);
      const { items, total } = await audit.list({
        actor: 'user-001@example.com',
      });
      expect(total).toBe(1);
      expect(items[0].details).toEqual({
        groupId: 'env-a:g@example.com',
        status: 'queued',
      });
      expect(Object.keys(audit).sort()).toEqual(['append', 'iterate', 'list']);
    });
  });

  describe('telemetry retention', () => {
    it('deletes calls older than 10 days', async () => {
      await migrateLatest(knex);
      const now = new Date('2026-01-20T00:00:00.000Z');
      const recorder = createDatabaseTelemetryRecorder({
        knex,
        table: LOOKER_TABLES.telemetry,
        now: () => now,
      });
      await knex(LOOKER_TABLES.telemetry).del();
      await recorder.record({
        target: 'looker',
        operation: 'login',
        origin: 'JOB',
        durationMs: 5,
        outcome: 'ok',
        occurredAt: new Date('2026-01-05T00:00:00.000Z'),
      });
      await recorder.record({
        target: 'looker',
        operation: 'login',
        origin: 'JOB',
        durationMs: 5,
        outcome: 'ok',
        occurredAt: new Date('2026-01-15T00:00:00.000Z'),
      });
      expect(await recorder.purge()).toBe(1);
      expect(await knex(LOOKER_TABLES.telemetry).count({ n: '*' })).toEqual([
        { n: '1' },
      ]);
    });
  });
});
