import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  readLookerCoreAdminConfig,
  type LookerCoreAdminConfig,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { Knex } from 'knex';
import { createLookerAuditLog } from '../database/auditLog';
import { LookerStore } from '../database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from '../database/migrations';
import {
  AccessError,
  AccessService,
  type DirectoryActivity,
} from './AccessService';
import { createMembershipWriter } from './membershipWriter';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

const VIEW = 'env-a:looker-alpha-viewers@example.com';
const VIEW_B = 'env-a:looker-beta-viewers@example.com';
const DEV = 'env-a:looker-alpha-developers@example.com';

interface Opts {
  shadowMode?: boolean;
  activity?: Record<string, DirectoryActivity | 'throw'>;
  viewerTierCap?: number;
  devSeatCap?: number;
  allowedUserEmailDomains?: string[];
  approvedGrantMaxAge?: number;
}

function config(o: Opts): LookerCoreAdminConfig {
  const r = readLookerCoreAdminConfig(
    {
      shadowMode: o.shadowMode ?? false,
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
      tiers: {
        viewer:
          o.viewerTierCap === undefined
            ? {}
            : { globalSeatCap: o.viewerTierCap },
        developer: {},
      },
      governance: {
        defaultApprovers: ['approver@example.com'],
        ...(o.approvedGrantMaxAge === undefined
          ? {}
          : { approvedGrantMaxAge: o.approvedGrantMaxAge }),
        ...(o.allowedUserEmailDomains
          ? { allowedUserEmailDomains: o.allowedUserEmailDomains }
          : {}),
        managedGroups: [
          {
            env: 'env-a',
            domain: 'domain-alpha',
            roleTier: 'viewer',
            groupEmail: 'looker-alpha-viewers@example.com',
            managerEmail: 'manager@example.com',
            preApproved: true,
            seatCap: 1,
          },
          {
            env: 'env-a',
            domain: 'domain-beta',
            roleTier: 'viewer',
            groupEmail: 'looker-beta-viewers@example.com',
            managerEmail: 'manager@example.com',
            preApproved: true,
          },
          {
            env: 'env-a',
            domain: 'domain-alpha',
            roleTier: 'developer',
            groupEmail: 'looker-alpha-developers@example.com',
            managerEmail: 'manager@example.com',
            ...(o.devSeatCap === undefined ? {} : { seatCap: o.devSeatCap }),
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
  'AccessService on %p',
  databaseId => {
    let knex: Knex;
    beforeAll(async () => {
      knex = await databases.init(databaseId);
      await migrateLatest(knex);
    });
    afterEach(() => jest.restoreAllMocks());

    async function setup(opts: Opts = {}) {
      for (const t of [
        LOOKER_TABLES.memberships,
        LOOKER_TABLES.requests,
        LOOKER_TABLES.groups,
        LOOKER_TABLES.audit,
      ]) {
        await knex(t).del();
      }
      const cfg = config(opts);
      const store = new LookerStore(knex);
      await store.syncManagedGroups(cfg.governance.managedGroups);
      const groups = createSimulatedCloudIdentityGroupsClient({
        'looker-alpha-viewers@example.com': [],
        'looker-beta-viewers@example.com': [],
        'looker-alpha-developers@example.com': [],
      });
      const audit = createLookerAuditLog(knex);
      let shadowOverride: boolean | undefined;
      const writer = createMembershipWriter({
        groupsClient: groups,
        audit,
        logger: mockServices.logger.mock(),
        shadowModeFor: env =>
          shadowOverride ??
          cfg.environments.find(e => e.id === env)!.shadowMode,
        getGroup: id => store.getGroup(id),
      });
      const setShadowMode = (on: boolean) => {
        shadowOverride = on;
      };
      const logger = mockServices.logger.mock();
      let clock = Date.parse('2026-01-10T00:00:00.000Z');
      const activity = { ...opts.activity };
      const service = new AccessService({
        stillUnused: async () => 'unused',
        store,
        writer,
        config: cfg,
        activityOf: async email => {
          const a = activity[email] ?? 'active';
          if (a === 'throw') throw new Error('directory down');
          return a;
        },
        logger,
        now: () => new Date((clock += 1000)),
      });
      const requestAudit = async () =>
        (
          await knex(LOOKER_TABLES.audit)
            .where('action', 'like', 'looker.request.%')
            .orderBy('id')
        ).map(r => [r.action, r.target, r.details_json.status]);
      const members = (email: string) =>
        [...(groups.state.get(email) ?? [])].sort();
      const advance = (days: number) => {
        clock += days * 86_400_000;
      };
      return {
        advance,
        cfg,
        service,
        store,
        groups,
        writer,
        logger,
        setShadowMode,
        activity,
        requestAudit,
        members,
      };
    }

    const grant = (target: string, groupId = VIEW) => ({
      requestType: 'grant' as const,
      groupId,
      targetEmail: target,
      justification: 'Quarterly dashboards',
    });
    const revoke = (groupId = VIEW, targetEmail?: string) => ({
      requestType: 'revoke' as const,
      groupId,
      justification: 'No longer needed',
      ...(targetEmail ? { targetEmail } : {}),
    });

    /**
     * Pauses the next request decision inside its locks, after every read and before its insert: the window in
     * which a second writer without the same locks would decide on stale seats.
     */
    function pauseNextDecision() {
      let release!: () => void;
      const gate = new Promise<void>(r => {
        release = r;
      });
      let reached!: () => void;
      const paused = new Promise<void>(r => {
        reached = r;
      });
      const original = LookerStore.prototype.insertRequest;
      const spy = jest
        .spyOn(LookerStore.prototype, 'insertRequest')
        .mockImplementation(async function pausedInsert(this: LookerStore, r) {
          spy.mockRestore();
          reached();
          await gate;
          return original.call(this, r);
        });
      return { paused, release };
    }

    /** Resolves once another session waits on an advisory lock (PostgreSQL `pg_locks`). */
    async function lockWaiter(): Promise<'waiting'> {
      for (;;) {
        const [{ n }] = await knex('pg_locks')
          .where({ locktype: 'advisory', granted: false })
          .count({ n: '*' });
        if (Number(n) > 0) return 'waiting';
        await new Promise(r => setTimeout(r, 20));
      }
    }

    it('provisions a pre-approved request with a free seat, and audits it', async () => {
      const h = await setup();
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      expect(r.status).toBe('provisioned');
      expect(h.members('looker-alpha-viewers@example.com')).toEqual([
        'user-001@example.com',
      ]);
      expect(await h.store.getSeat(VIEW, 'user-001@example.com')).toEqual(
        expect.objectContaining({ status: 'active', requestId: r.id }),
      );
      expect(await h.requestAudit()).toEqual([
        ['looker.request.create', 'user-001@example.com', 'approved'],
        ['looker.request.provision', 'user-001@example.com', 'provisioned'],
      ]);
    });

    it('in shadow mode, approves without writing and keeps the seat reserved', async () => {
      const h = await setup({ shadowMode: true });
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      expect(r.status).toBe('approved');
      expect(h.members('looker-alpha-viewers@example.com')).toEqual([]);
      const next = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      expect([next.status, next.queuePosition]).toEqual(['queued', 1]);
    });

    it('queues when the group is full, promotes the head of the queue in the revoke, and audits the promotion', async () => {
      const h = await setup();
      await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      const q2 = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      const q3 = await h.service.createRequest(
        'user-003@example.com',
        grant('user-003@example.com'),
      );
      expect([
        q2.status,
        q2.queuePosition,
        q3.status,
        q3.queuePosition,
      ]).toEqual(['queued', 1, 'queued', 2]);
      const rv = await h.service.createRequest(
        'user-001@example.com',
        revoke(),
      );
      expect(rv.status).toBe('revoked');
      expect((await h.store.getRequest(q2.id))!.status).toBe('provisioned');
      expect(await h.store.getRequest(q3.id)).toEqual(
        expect.objectContaining({ status: 'queued', queuePosition: 1 }),
      );
      expect(h.members('looker-alpha-viewers@example.com')).toEqual([
        'user-002@example.com',
      ]);
      expect(await h.requestAudit()).toContainEqual([
        'looker.request.promote',
        'user-002@example.com',
        'approved',
      ]);
    });

    it('stamps queuedAt when a request is queued at creation (#42)', async () => {
      const h = await setup();
      await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      const q = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      expect(q.status).toBe('queued');
      const stored = await h.store.getRequest(q.id);
      // The entry time is the creation time itself, not a fallback read from `created_at`.
      expect(stored!.queuedAt).toBeDefined();
      expect(stored!.queuedAt).toBe(stored!.createdAt);
      const raw = await knex(LOOKER_TABLES.requests)
        .where({ id: q.id })
        .first();
      expect(raw.queued_at).not.toBeNull();
    });

    it('gives a freed seat to the head of the queue before a new request', async () => {
      const h = await setup();
      await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      const q2 = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      // A seat freed outside the revoke path (as a reclaim job would), not promoted yet.
      const seat = await h.store.getSeat(VIEW, 'user-001@example.com');
      await h.store.updateMembership(seat!.id, { status: 'reclaimed' });
      const late = await h.service.createRequest(
        'user-003@example.com',
        grant('user-003@example.com'),
      );
      expect((await h.store.getRequest(q2.id))!.status).toBe('provisioned');
      expect([late.status, late.queuePosition]).toEqual(['queued', 1]);
    });

    it('routes a developer request to approval, and only an eligible approver decides it, audited', async () => {
      const h = await setup();
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com', DEV),
      );
      expect(r.status).toBe('pending_approval');
      for (const actor of ['manager@example.com', 'user-001@example.com']) {
        await expect(
          h.service.approve(r.id, actor, {}, { isAdmin: false }),
        ).rejects.toMatchObject({ code: 'NOT_AN_APPROVER', status: 403 });
      }
      await expect(
        h.service.approve(r.id, 'user-001@example.com', {}, { isAdmin: true }),
      ).rejects.toMatchObject({ code: 'NOT_AN_APPROVER' });
      const approved = await h.service.approve(
        r.id,
        'Approver@Example.com',
        { comment: 'ok' },
        { isAdmin: false },
      );
      expect(approved.status).toBe('provisioned');
      expect(approved.approverEmail).toBe('approver@example.com');
      await expect(
        h.service.approve(r.id, 'approver@example.com', {}, { isAdmin: false }),
      ).rejects.toMatchObject({ code: 'NOT_PENDING', status: 409 });
      expect(await h.requestAudit()).toEqual([
        ['looker.request.create', 'user-001@example.com', 'pending_approval'],
        ['looker.request.approve', 'user-001@example.com', 'approved'],
        ['looker.request.provision', 'user-001@example.com', 'provisioned'],
      ]);
    });

    it('queues an approval when the group is full', async () => {
      const h = await setup({ devSeatCap: 1 });
      const a = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com', DEV),
      );
      const b = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com', DEV),
      );
      const ctx = { isAdmin: false };
      await h.service.approve(a.id, 'approver@example.com', {}, ctx);
      const second = await h.service.approve(
        b.id,
        'approver@example.com',
        {},
        ctx,
      );
      expect([second.status, second.queuePosition]).toEqual(['queued', 1]);
    });

    it('gives a freed seat to the request that entered the queue first, not the oldest one (#38)', async () => {
      const h = await setup({ devSeatCap: 1 });
      const ctx = { isAdmin: false };
      const reqs: Awaited<ReturnType<typeof h.service.createRequest>>[] = [];
      for (const u of ['user-001', 'user-002', 'user-003']) {
        reqs.push(
          await h.service.createRequest(
            `${u}@example.com`,
            grant(`${u}@example.com`, DEV),
          ),
        );
      }
      const [holder, created2nd, created3rd] = reqs;
      await h.service.approve(holder.id, 'approver@example.com', {}, ctx);
      // The third request is approved (and queued) before the second one.
      const q3 = await h.service.approve(
        created3rd.id,
        'approver@example.com',
        {},
        ctx,
      );
      const q2 = await h.service.approve(
        created2nd.id,
        'approver@example.com',
        {},
        ctx,
      );
      expect([q3.queuePosition, q2.queuePosition]).toEqual([1, 2]);
      expect(q2.queuedAt! > q3.queuedAt!).toBe(true);
      await h.service.createRequest(
        'approver@example.com',
        revoke(DEV, 'user-001@example.com'),
        { isAdmin: true },
      );
      expect((await h.store.getRequest(created3rd.id))!.status).toBe(
        'provisioned',
      );
      expect(await h.store.getRequest(created2nd.id)).toMatchObject({
        status: 'queued',
        queuePosition: 1,
      });
    });

    it('refuses to approve a request of a group removed from configuration', async () => {
      const h = await setup();
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com', DEV),
      );
      const cfg = config({});
      await h.store.syncManagedGroups(
        cfg.governance.managedGroups.filter(g => g.id !== DEV),
      );
      await expect(
        h.service.approve(r.id, 'approver@example.com', {}, { isAdmin: false }),
      ).rejects.toMatchObject({ code: 'GROUP_INACTIVE' });
    });

    it('rejects with a mandatory reason', async () => {
      const h = await setup();
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com', DEV),
      );
      await expect(
        h.service.reject(r.id, 'approver@example.com', '  ', {
          isAdmin: false,
        }),
      ).rejects.toMatchObject({ status: 400 });
      const rejected = await h.service.reject(
        r.id,
        'approver@example.com',
        'No budget',
        { isAdmin: false },
      );
      expect([rejected.status, rejected.decisionReason]).toEqual([
        'rejected',
        'No budget',
      ]);
      expect(await h.requestAudit()).toEqual([
        ['looker.request.create', 'user-001@example.com', 'pending_approval'],
        ['looker.request.reject', 'user-001@example.com', 'rejected'],
      ]);
    });

    it('writes no state change without its audit row', async () => {
      const h = await setup();
      jest
        .spyOn(LookerStore.prototype, 'appendAudit')
        .mockRejectedValueOnce(new Error('audit down'));
      await expect(
        h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        ),
      ).rejects.toThrow('audit down');
      expect(await h.store.listRequests({})).toEqual([]);
      expect(h.members('looker-alpha-viewers@example.com')).toEqual([]);
    });

    it('keeps a request approved when Cloud Identity fails, and provisions it on retry', async () => {
      const h = await setup();
      const add = jest
        .spyOn(h.groups, 'addMember')
        .mockRejectedValueOnce(new Error('upstream down'));
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      expect(r.status).toBe('approved');
      expect(await h.service.retryApproved()).toEqual([r.id]);
      expect((await h.store.getRequest(r.id))!.status).toBe('provisioned');
      expect(add).toHaveBeenCalledTimes(2);
    });

    it('fails a grant that Cloud Identity refuses for good (INVALID_REQUEST): seat freed, audited, never retried', async () => {
      // An address gcp-core's Cloud Identity client refuses (e.g. stored before the stricter format): the request
      // must not stay approved for ever holding the seat.
      const h = await setup();
      const add = jest
        .spyOn(h.groups, 'addMember')
        .mockRejectedValueOnce(
          new GcpCoreError('INVALID_REQUEST', 'not a valid e-mail address'),
        );
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      expect(r.status).toBe('failed');
      expect(r.decisionReason).toBe('TARGET_REFUSED');
      expect(await h.store.getSeat(VIEW, 'user-001@example.com')).toBeFalsy();
      expect(await h.service.retryApproved()).toEqual([]);
      expect(add).toHaveBeenCalledTimes(1);
      // The seat is free again: the next requester takes it at once.
      const next = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      expect(next.status).toBe('provisioned');
      expect(await h.requestAudit()).toContainEqual([
        'looker.request.fail',
        'user-001@example.com',
        'failed',
      ]);
    });

    it('gives the seat of a refused grant to the head of the queue', async () => {
      const h = await setup({ shadowMode: true });
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      const q = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      expect([r.status, q.status]).toEqual(['approved', 'queued']);
      h.setShadowMode(false);
      jest
        .spyOn(h.groups, 'addMember')
        .mockRejectedValueOnce(
          new GcpCoreError('INVALID_REQUEST', 'not a valid e-mail address'),
        );
      await h.service.retryApproved();
      expect((await h.store.getRequest(r.id))!.status).toBe('failed');
      expect((await h.store.getRequest(q.id))!.status).toBe('provisioned');
    });

    it('fails a removal Cloud Identity refuses for good (INVALID_REQUEST): seat released to the queue, logged, audited once, never retried', async () => {
      // A seat stored before the stricter format: its revoke must not stay approved and be retried for ever.
      // Operator decision of 2026-12-09: the seat is released (queue promoted) even though the account may still be
      // in the group; the warning says to remove it by hand.
      const h = await setup();
      await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      const q = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      expect(q.status).toBe('queued');
      const remove = jest
        .spyOn(h.groups, 'removeMember')
        .mockRejectedValue(
          new GcpCoreError('INVALID_REQUEST', 'not a valid e-mail address'),
        );
      const r = await h.service.createRequest('user-001@example.com', revoke());
      expect([r.status, r.decisionReason]).toEqual([
        'failed',
        'TARGET_REFUSED',
      ]);
      expect(await h.service.retryApproved()).toEqual([]);
      expect(await h.service.retryApproved()).toEqual([]);
      expect(remove).toHaveBeenCalledTimes(1);
      // The seat is released and the head of the queue takes it, in the same pass.
      expect(
        await h.store.getSeat(VIEW, 'user-001@example.com'),
      ).toBeUndefined();
      expect((await h.store.getRequest(q.id))!.status).toBe('provisioned');
      // The account the removal could not reach is still in the group: the seat count no longer matches it.
      expect(h.members('looker-alpha-viewers@example.com')).toEqual([
        'user-001@example.com',
        'user-002@example.com',
      ]);
      expect(
        (await h.requestAudit()).filter(a => a[0] === 'looker.request.fail'),
      ).toEqual([['looker.request.fail', 'user-001@example.com', 'failed']]);
      expect(
        h.logger.warn.mock.calls.filter(c =>
          String(c[0]).includes('refused the revoke for good'),
        ),
      ).toEqual([
        [
          `Request ${r.id}: Cloud Identity refused the revoke for good (INVALID_REQUEST); request failed, seat released; the account may still be in the group: remove it by hand`,
        ],
      ]);
    });

    it('logs a refused write as failed only when it moved the request to failed', async () => {
      const h = await setup();
      jest.spyOn(h.groups, 'addMember').mockImplementationOnce(async () => {
        // The request leaves `approved` (e.g. cancelled by an admin) while the write is in flight.
        await knex(LOOKER_TABLES.requests)
          .where({ status: 'approved' })
          .update({ status: 'rejected' });
        throw new GcpCoreError('INVALID_REQUEST', 'not a valid e-mail address');
      });
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      expect(r.status).toBe('rejected');
      expect(h.logger.warn).not.toHaveBeenCalledWith(
        expect.stringMatching(/request failed/),
      );
      expect((await h.requestAudit()).map(a => a[0])).not.toContain(
        'looker.request.fail',
      );
    });

    it('provisions, without a retry, a write done whose audit row was lost (AuditAfterWriteError)', async () => {
      const h = await setup();
      const add = jest.spyOn(h.writer, 'add').mockImplementationOnce(() => {
        const e = new Error(
          'looker.membership.add: executed, but the audit row could not be stored',
        );
        e.name = 'AuditAfterWriteError';
        (e as any).executed = true;
        return Promise.reject(e);
      });
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      expect(r.status).toBe('provisioned');
      expect(add).toHaveBeenCalledTimes(1);
      expect(h.logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('failed'),
      );
      expect(h.logger.error).toHaveBeenCalledWith(
        expect.stringContaining('write done, audit row lost'),
      );
    });

    it('re-validates on retry: a target gone inactive is rejected and its reserved seat freed', async () => {
      const h = await setup({ shadowMode: true });
      const r = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      h.activity['user-001@example.com'] = 'inactive';
      await h.service.retryApproved();
      expect(await h.store.getRequest(r.id)).toMatchObject({
        status: 'rejected',
        decisionReason: 'TARGET_INACTIVE',
      });
    });

    it.each([['active'], ['unknown']] as const)(
      're-validates on retry: an approved grant of a group removed from configuration is rejected (directory %s)',
      async activity => {
        const h = await setup({ shadowMode: true });
        const r = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        expect(r.status).toBe('approved');
        await h.store.syncManagedGroups(
          config({}).governance.managedGroups.filter(g => g.id !== VIEW),
        );
        h.activity['user-001@example.com'] = activity;
        await h.service.retryApproved();
        expect(await h.store.getRequest(r.id)).toMatchObject({
          status: 'rejected',
          decisionReason: 'GROUP_INACTIVE',
        });
        expect(await h.requestAudit()).toContainEqual([
          'looker.request.reject',
          'user-001@example.com',
          'rejected',
        ]);
      },
    );

    it('records in the audit row that a refused write released a seat (#47)', async () => {
      const h = await setup();
      await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      const refuse = new GcpCoreError('INVALID_REQUEST', 'refused');
      jest.spyOn(h.groups, 'removeMember').mockRejectedValueOnce(refuse);
      await h.service.createRequest('user-001@example.com', revoke());
      jest.spyOn(h.groups, 'addMember').mockRejectedValueOnce(refuse);
      await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      const rows = await knex(LOOKER_TABLES.audit)
        .where('action', 'looker.request.fail')
        .orderBy('id');
      expect(rows.map(r => [r.target, r.details_json.seatReleased])).toEqual([
        ['user-001@example.com', true],
        ['user-002@example.com', true],
      ]);
    });

    describe('an approved grant the directory does not confirm (#39)', () => {
      /** user-001 holds the only seat as an approved grant, user-002 waits behind it. */
      async function stuck(opts: Opts = {}) {
        const h = await setup({
          activity: { 'user-001@example.com': 'active' },
          ...opts,
        });
        h.setShadowMode(true);
        const first = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        const next = await h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com'),
        );
        h.setShadowMode(false);
        h.activity['user-001@example.com'] = 'unknown';
        const state = async () => [
          (await h.store.getRequest(first.id))!.status,
          (await h.store.getRequest(next.id))!.status,
        ];
        return { ...h, first, next, state };
      }

      it('is rejected as TARGET_UNCONFIRMED after 7 days by default, and the queue moves up', async () => {
        const h = await stuck();
        h.advance(6);
        await h.service.retryApproved();
        expect(await h.state()).toEqual(['approved', 'queued']);
        h.advance(2);
        await h.service.retryApproved();
        expect(await h.state()).toEqual(['rejected', 'provisioned']);
        expect((await h.store.getRequest(h.first.id))!.decisionReason).toBe(
          'TARGET_UNCONFIRMED',
        );
        expect(await h.requestAudit()).toContainEqual([
          'looker.request.reject',
          'user-001@example.com',
          'rejected',
        ]);
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([
          'user-002@example.com',
        ]);
      });

      it('counts from the last time the directory confirmed it', async () => {
        const h = await stuck({ approvedGrantMaxAge: 3 });
        h.setShadowMode(true);
        h.advance(10);
        h.activity['user-001@example.com'] = 'active';
        await h.service.retryApproved();
        h.activity['user-001@example.com'] = 'unknown';
        h.advance(2);
        await h.service.retryApproved();
        expect(await h.state()).toEqual(['approved', 'queued']);
        h.advance(2);
        await h.service.retryApproved();
        expect((await h.state())[0]).toBe('rejected');
      });

      it.each([
        ['the directory cannot be reached', 'throw' as const, undefined],
        ['the limit is 0', 'unknown' as const, 0],
      ])('is kept when %s', async (_n, state, approvedGrantMaxAge) => {
        const h = await stuck({ approvedGrantMaxAge });
        h.activity['user-001@example.com'] = state;
        h.advance(400);
        await h.service.retryApproved();
        expect(await h.state()).toEqual(['approved', 'queued']);
      });

      it('leaves a removal to be written: only grants and replacements are cancelled', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        const remove = h.groups.removeMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'removeMember')
          .mockImplementationOnce(async (group, member) => {
            await remove(group, member);
            throw new Error('timeout');
          });
        const r = await h.service.createRequest(
          'user-001@example.com',
          revoke(),
        );
        await expect(
          h.service.cancel(r.id, 'admin@example.com', 'Stuck', {
            isAdmin: true,
          }),
        ).rejects.toMatchObject({ code: 'NOT_CANCELLABLE', status: 409 });
        await h.service.retryApproved();
        expect((await h.store.getRequest(r.id))!.status).toBe('revoked');
        expect(await h.store.listSeats({ groupId: VIEW })).toEqual([]);
      });

      it('is cancelled by an administrator with a reason, audited, and the queue moves up', async () => {
        const h = await stuck();
        const admin = { isAdmin: true };
        await expect(
          h.service.cancel(h.first.id, 'manager@example.com', 'Left', {
            isAdmin: false,
          }),
        ).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
        await expect(
          h.service.cancel(h.next.id, 'admin@example.com', 'Left', admin),
        ).rejects.toMatchObject({ code: 'NOT_APPROVED', status: 409 });
        await expect(
          h.service.cancel(h.first.id, 'admin@example.com', '  ', admin),
        ).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
        const r = await h.service.cancel(
          h.first.id,
          'admin@example.com',
          'Left the company',
          admin,
        );
        expect(r).toMatchObject({
          status: 'rejected',
          approverEmail: 'admin@example.com',
          decisionReason: 'Left the company',
        });
        expect(await h.state()).toEqual(['rejected', 'provisioned']);
        expect(await h.requestAudit()).toContainEqual([
          'looker.request.cancel',
          'user-001@example.com',
          'rejected',
        ]);
      });
    });

    it('removes the member of an approved revoke on a group removed from the configuration (#39)', async () => {
      const h = await setup();
      await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com'),
      );
      h.setShadowMode(true);
      const r = await h.service.createRequest('user-001@example.com', revoke());
      await h.store.syncManagedGroups(
        h.cfg.governance.managedGroups.filter(g => g.id !== VIEW),
      );
      h.setShadowMode(false);
      await h.service.retryApproved();
      expect((await h.store.getRequest(r.id))!.status).toBe('revoked');
      expect(h.members('looker-alpha-viewers@example.com')).toEqual([]);
      expect(await h.store.getSeat(VIEW, 'user-001@example.com')).toBe(
        undefined,
      );
    });

    describe('an add that may have landed is taken back (#40)', () => {
      const VIEWERS = 'looker-alpha-viewers@example.com';
      /** The next add reaches Cloud Identity, then answers an error. */
      function landsThenFails(h: Awaited<ReturnType<typeof setup>>) {
        const add = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (group, member) => {
            await add(group, member);
            throw new Error('timeout');
          });
      }
      /** At rest: the members of the group are the users holding a seat. */
      async function expectNoMemberWithoutSeat(
        h: Awaited<ReturnType<typeof setup>>,
      ) {
        const seats = await h.store.listSeats({ groupId: VIEW });
        expect(h.members(VIEWERS)).toEqual(seats.map(s => s.userEmail).sort());
      }

      it('when the outgoing user of the replacement left meanwhile', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        await h.service.createRequest(
          'user-003@example.com',
          grant('user-003@example.com'),
        );
        landsThenFails(h);
        const r = await h.service.replace(
          'manager@example.com',
          {
            groupId: VIEW,
            outgoingUserEmail: 'user-001@example.com',
            incomingUserEmail: 'user-002@example.com',
            reason: 'Team change',
          },
          { isAdmin: false },
        );
        expect(r.status).toBe('approved');
        await h.service.createRequest('user-001@example.com', revoke());
        await h.service.retryApproved();
        expect((await h.store.getRequest(r.id))!.status).toBe('rejected');
        expect(h.members(VIEWERS)).toEqual(['user-003@example.com']);
        await expectNoMemberWithoutSeat(h);
      });

      it('when the account of a grant goes inactive before the retry', async () => {
        const h = await setup();
        landsThenFails(h);
        const r = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        h.activity['user-001@example.com'] = 'inactive';
        await h.service.retryApproved();
        expect((await h.store.getRequest(r.id))!.status).toBe('rejected');
        expect(h.members(VIEWERS)).toEqual([]);
      });

      it('when an administrator cancels the request, after or during the add', async () => {
        const h = await setup();
        const admin = { isAdmin: true };
        landsThenFails(h);
        const first = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        await h.service.cancel(first.id, 'admin@example.com', 'No', admin);
        expect(h.members(VIEWERS)).toEqual([]);

        const add = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (group, member) => {
            const [pending] = await h.store.listRequests({
              statuses: ['approved'],
            });
            await h.service.cancel(
              pending.id,
              'admin@example.com',
              'No',
              admin,
            );
            await add(group, member);
          });
        await h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com'),
        );
        await h.service.retryApproved();
        expect(h.members(VIEWERS)).toEqual([]);
        await expectNoMemberWithoutSeat(h);
      });

      /** The next add waits for `during`, then lands and answers an error. */
      function failsAfter(
        h: Awaited<ReturnType<typeof setup>>,
        during: () => Promise<void>,
      ) {
        const add = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (group, member) => {
            await during();
            await add(group, member);
            throw new Error('timeout');
          });
      }
      const cancelPending = async (h: Awaited<ReturnType<typeof setup>>) => {
        const [pending] = await h.store.listRequests({
          statuses: ['approved'],
        });
        await h.service.cancel(pending.id, 'admin@example.com', 'No', {
          isAdmin: true,
        });
      };

      it('when a grant is cancelled during an add that lands and then errors', async () => {
        const h = await setup();
        failsAfter(h, () => cancelPending(h));
        const r = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        expect(r.status).toBe('rejected');
        expect(h.members(VIEWERS)).toEqual([]);
      });

      it('when a replacement is cancelled during an add that lands and then errors', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        failsAfter(h, () => cancelPending(h));
        const r = await h.service.replace(
          'manager@example.com',
          {
            groupId: VIEW,
            outgoingUserEmail: 'user-001@example.com',
            incomingUserEmail: 'user-002@example.com',
            reason: 'Team change',
          },
          { isAdmin: false },
        );
        expect(r.status).toBe('rejected');
        expect(h.members(VIEWERS)).toEqual(['user-001@example.com']);
        await expectNoMemberWithoutSeat(h);
      });

      it('when another run rejects the request during an add that errors', async () => {
        const h = await setup();
        failsAfter(h, async () => {
          h.activity['user-001@example.com'] = 'inactive';
          await h.service.retryApproved();
        });
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        expect(h.members(VIEWERS)).toEqual([]);
      });

      it('when the seat is given up while a second attempt of the same add is in flight', async () => {
        const h = await setup();
        const add = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (group, member) => {
            // A retry finishes the request, then the user gives the seat up; this attempt lands after both.
            await h.service.retryApproved();
            await h.service.createRequest('user-001@example.com', revoke());
            await add(group, member);
          });
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        expect(h.members(VIEWERS)).toEqual([]);
        await expectNoMemberWithoutSeat(h);
      });

      it('leaves alone a later grant still waiting for its write', async () => {
        const h = await setup();
        failsAfter(h, async () => {
          await cancelPending(h);
          jest
            .spyOn(h.groups, 'addMember')
            .mockRejectedValueOnce(new Error('down'));
          await h.service.createRequest(
            'user-001@example.com',
            grant('user-001@example.com'),
          );
        });
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        const requests = await h.store.listRequests({});
        // The one removal is that of the cancellation: none is added against the grant now waiting.
        expect(
          requests.map(r => `${r.requestType} ${r.status}`).sort(),
        ).toEqual(['grant approved', 'grant rejected', 'revoke revoked']);
      });

      it('takes the member back when the grant it was left to is cancelled untried', async () => {
        const h = await setup();
        failsAfter(h, async () => {
          await cancelPending(h);
          // A later grant waits, its own add not sent yet.
          h.setShadowMode(true);
          await h.service.createRequest(
            'user-001@example.com',
            grant('user-001@example.com'),
          );
          h.setShadowMode(false);
        });
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        expect(h.members(VIEWERS)).toEqual(['user-001@example.com']);
        await cancelPending(h);
        expect(h.members(VIEWERS)).toEqual([]);
      });

      it('keeps a member who holds a seat by another way', async () => {
        const h = await setup();
        landsThenFails(h);
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        await h.store.insertMembership({
          userEmail: 'user-001@example.com',
          groupId: VIEW,
          source: 'sync',
          provisionedAt: '2026-01-10T00:00:00.000Z',
          status: 'active',
        });
        await cancelPending(h);
        expect(h.members(VIEWERS)).toEqual(['user-001@example.com']);
        expect(await h.store.listRequests({})).toHaveLength(1);
      });

      it('remembers a real attempt when a later one is skipped by shadow mode', async () => {
        const h = await setup();
        landsThenFails(h);
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        h.setShadowMode(true);
        await h.service.retryApproved();
        await cancelPending(h);
        h.setShadowMode(false);
        await h.service.retryApproved();
        expect(h.members(VIEWERS)).toEqual([]);
      });

      it('writes no removal for an add that shadow mode skipped', async () => {
        const h = await setup({ shadowMode: true });
        const r = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        h.activity['user-001@example.com'] = 'inactive';
        await h.service.retryApproved();
        expect(await h.store.listRequests({})).toEqual([
          expect.objectContaining({ id: r.id, status: 'rejected' }),
        ]);
      });
    });

    describe('a member who was in the group before the request (#85)', () => {
      const VIEWERS = 'looker-alpha-viewers@example.com';
      const who = 'user-001@example.com';
      const admin = { isAdmin: true };
      type Setup = Awaited<ReturnType<typeof setup>>;
      /** A member of the group the plugin holds no seat for: there before the plugin was. */
      async function existing(opts: Opts = {}) {
        const h = await setup(opts);
        await h.groups.addMember(VIEWERS, who);
        return h;
      }
      const addFails = (h: Setup) =>
        jest
          .spyOn(h.groups, 'addMember')
          .mockRejectedValueOnce(new Error('timeout'));
      const cancelPending = async (h: Setup) => {
        const [r] = await h.store.listRequests({ statuses: ['approved'] });
        await h.service.cancel(r.id, 'admin@example.com', 'No', admin);
      };
      const kept = async (h: Setup) => {
        expect(h.members(VIEWERS)).toContain(who);
        expect(await h.store.listRequests({ statuses: ['approved'] })).toEqual(
          [],
        );
      };
      const keptRows = () =>
        knex(LOOKER_TABLES.audit)
          .where('action', 'looker.request.keep_member')
          .then(rows => rows.map(r => r.details_json.membershipBefore));

      it('stays when a grant whose add failed is cancelled, audited', async () => {
        const h = await existing();
        addFails(h);
        await h.service.createRequest(who, grant(who));
        await cancelPending(h);
        await kept(h);
        expect(await keptRows()).toEqual(['member']);
      });

      it('stays when a retry rejects the grant', async () => {
        const h = await existing();
        addFails(h);
        await h.service.createRequest(who, grant(who));
        h.activity[who] = 'inactive';
        await h.service.retryApproved();
        await kept(h);
      });

      it('stays when the grant is cancelled during an add that errors', async () => {
        const h = await existing();
        jest.spyOn(h.groups, 'addMember').mockImplementationOnce(async () => {
          await cancelPending(h);
          throw new Error('timeout');
        });
        await h.service.createRequest(who, grant(who));
        await kept(h);
      });

      it('stays when the replacement bringing them in is rejected', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com'),
        );
        await h.groups.addMember(VIEWERS, who);
        addFails(h);
        await h.service.replace(
          'manager@example.com',
          {
            groupId: VIEW,
            outgoingUserEmail: 'user-002@example.com',
            incomingUserEmail: who,
            reason: 'Team change',
          },
          { isAdmin: false },
        );
        await h.service.createRequest('user-002@example.com', revoke());
        await h.service.retryApproved();
        await kept(h);
      });

      it('is taken back all the same when the first look showed them absent', async () => {
        const h = await setup();
        const add = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (group, member) => {
            await add(group, member);
            throw new Error('timeout');
          })
          .mockRejectedValueOnce(new Error('timeout'));
        await h.service.createRequest(who, grant(who));
        // The retry finds them in the group: its own first add put them there.
        await h.service.retryApproved();
        await cancelPending(h);
        expect(h.members(VIEWERS)).toEqual([]);
      });

      it('stays when the group could not be read, which is not the same as absent', async () => {
        const h = await setup();
        // The look-up answers `unknown` (`denied`): a missing right.
        h.groups.denied.add(VIEWERS);
        const add = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (group, member) => {
            await add(group, member);
            throw new Error('timeout');
          });
        await h.service.createRequest(who, grant(who));
        await cancelPending(h);
        await kept(h);
        expect(await keptRows()).toEqual(['unknown']);
      });

      it('reads nothing in shadow mode', async () => {
        const h = await setup({ shadowMode: true });
        const read = jest.spyOn(h.groups, 'listMembers');
        const lookup = jest.spyOn(h.groups, 'lookupMember');
        await h.service.createRequest(who, grant(who));
        expect(read).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
      });

      it('stays when a removal filed before the upgrade is still pending', async () => {
        const h = await existing();
        const at = '2026-01-10T00:00:00.000Z';
        const closed = await h.store.insertRequest({
          requestType: 'grant',
          requesterEmail: who,
          targetEmail: who,
          groupId: VIEW,
          status: 'rejected',
          createdAt: at,
          addAttemptedAt: at,
        });
        const removal = await h.store.insertRequest({
          requestType: 'revoke',
          requesterEmail: who,
          targetEmail: who,
          groupId: VIEW,
          status: 'approved',
          createdAt: at,
          undoes: closed.id,
        });
        await h.service.retryApproved();
        await kept(h);
        expect(await h.store.getRequest(removal.id)).toMatchObject({
          status: 'rejected',
          decisionReason: 'MEMBER_KEPT',
        });
      });
    });

    describe('a removal still pending on an account (#41)', () => {
      const VIEWERS = 'looker-alpha-viewers@example.com';
      /** An undo of user-001 is pending: the add landed, the request was closed, the removal failed once. */
      async function pendingUndo() {
        const h = await setup();
        const add = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementationOnce(async (group, member) => {
            await add(group, member);
            throw new Error('timeout');
          });
        const first = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('upstream down'));
        await h.service.cancel(first.id, 'admin@example.com', 'No', {
          isAdmin: true,
        });
        return h;
      }

      it('says before sending that the removal is still pending', async () => {
        const h = await pendingUndo();
        await expect(
          h.service.preview('user-001@example.com', VIEW),
        ).resolves.toEqual({ outcome: 'refused', reason: 'REMOVAL_PENDING' });
      });

      it('refuses a new grant until the removal is written, so no grant is undone', async () => {
        const h = await pendingUndo();
        const again = () =>
          h.service.createRequest(
            'user-001@example.com',
            grant('user-001@example.com'),
          );
        await expect(again()).rejects.toMatchObject({
          code: 'REMOVAL_PENDING',
          status: 409,
        });
        await h.service.retryApproved();
        expect((await again()).status).toBe('provisioned');
        await h.service.retryApproved();
        expect(h.members(VIEWERS)).toEqual(['user-001@example.com']);
        expect(
          await h.store.getSeat(VIEW, 'user-001@example.com'),
        ).toBeDefined();
      });

      it('refuses the approval of a grant filed for that account too', async () => {
        const h = await pendingUndo();
        const filed = await h.service.createRequest(
          'user-009@example.com',
          grant('user-001@example.com'),
        );
        await expect(
          h.service.approve(
            filed.id,
            'manager@example.com',
            {},
            { isAdmin: false },
          ),
        ).rejects.toMatchObject({ code: 'REMOVAL_PENDING' });
      });

      it('closes the removal as superseded, audited, when the account holds a seat', async () => {
        const h = await pendingUndo();
        // Seated by another way (a sync) while the removal waited.
        await h.store.insertMembership({
          userEmail: 'user-001@example.com',
          groupId: VIEW,
          source: 'sync',
          provisionedAt: '2026-01-10T00:00:00.000Z',
          status: 'active',
        });
        await h.service.retryApproved();
        expect(h.members(VIEWERS)).toEqual(['user-001@example.com']);
        expect(await h.store.listRequests({ statuses: ['approved'] })).toEqual(
          [],
        );
        expect(await h.requestAudit()).toContainEqual([
          'looker.request.reject',
          'user-001@example.com',
          'rejected',
        ]);
      });
    });

    it('keeps retrying the other requests when one fails', async () => {
      const h = await setup({ shadowMode: true });
      const a = await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com', VIEW_B),
      );
      const b = await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com', VIEW_B),
      );
      h.activity['user-001@example.com'] = 'inactive';
      h.activity['user-002@example.com'] = 'inactive';
      jest
        .spyOn(LookerStore.prototype, 'getRequest')
        .mockRejectedValueOnce(new Error('db blip'));
      expect(await h.service.retryApproved()).toEqual([b.id]);
      expect((await h.store.getRequest(a.id))!.status).toBe('approved');
    });

    it('refuses a duplicate and a member, with the policy reason', async () => {
      const h = await setup();
      await h.service.createRequest(
        'user-001@example.com',
        grant('user-001@example.com', DEV),
      );
      await expect(
        h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com', DEV),
        ),
      ).rejects.toMatchObject({ code: 'DUPLICATE_REQUEST', status: 409 });
      await h.service.createRequest(
        'user-002@example.com',
        grant('user-002@example.com'),
      );
      await expect(
        h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com'),
        ),
      ).rejects.toMatchObject({ code: 'ALREADY_MEMBER', status: 409 });
      await expect(
        h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com', 'env-a:nope@example.com'),
        ),
      ).rejects.toMatchObject({ code: 'UNKNOWN_GROUP', status: 404 });
    });

    describe('the account that receives the seat', () => {
      it('sends a request for someone else to approval, even on a pre-approved group', async () => {
        const h = await setup();
        const r = await h.service.createRequest(
          'user-001@example.com',
          grant('user-002@example.com'),
        );
        expect(r.status).toBe('pending_approval');
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([]);
      });

      it('lets the group manager grant a team member directly', async () => {
        const h = await setup();
        const r = await h.service.createRequest(
          'manager@example.com',
          grant('user-002@example.com'),
        );
        expect(r.status).toBe('provisioned');
      });

      it.each([
        ['inactive', 'TARGET_INACTIVE', 409],
        ['unknown', 'UPSTREAM_UNAVAILABLE', 503],
        ['throw', 'UPSTREAM_UNAVAILABLE', 503],
      ] as const)(
        'refuses a target the directory reports %s',
        async (state, code, status) => {
          const h = await setup({
            activity: { 'user-001@example.com': state },
          });
          await expect(
            h.service.createRequest(
              'user-001@example.com',
              grant('user-001@example.com'),
            ),
          ).rejects.toMatchObject({ code, status });
          expect(await h.store.listRequests({})).toEqual([]);
        },
      );

      it('validates the account of a request for somebody else when it is approved', async () => {
        const h = await setup({
          activity: {
            'user-002@example.com': 'inactive',
            'user-003@example.com': 'unknown',
            'user-004@example.com': 'throw',
          },
        });
        const file = (target: string) =>
          h.service.createRequest('user-001@example.com', grant(target));
        const gone = await file('user-002@example.com');
        const unseen = await file('user-003@example.com');
        const outage = await file('user-004@example.com');
        expect([gone.status, unseen.status, outage.status]).toEqual(
          Array(3).fill('pending_approval'),
        );
        expect(h.logger.warn).not.toHaveBeenCalled();
        const decide = (id: string) =>
          h.service.approve(id, 'manager@example.com', {}, { isAdmin: false });
        // An account that cannot hold a seat, or that the directory does not confirm, takes none.
        for (const [r, code] of [
          [gone, 'TARGET_INACTIVE'],
          [unseen, 'UPSTREAM_UNAVAILABLE'],
          [outage, 'UPSTREAM_UNAVAILABLE'],
        ] as const) {
          await expect(decide(r.id)).rejects.toMatchObject({ code });
          expect((await h.store.getRequest(r.id))!.status).toBe(
            'pending_approval',
          );
          // Eligibility is checked first.
          await expect(
            h.service.approve(
              r.id,
              'user-009@example.com',
              {},
              { isAdmin: false },
            ),
          ).rejects.toMatchObject({ code: 'NOT_AN_APPROVER' });
        }
      });

      it('checks authorisation before any look-up, when approving and replacing', async () => {
        const h = await setup();
        const filed = await h.service.createRequest(
          'user-001@example.com',
          grant('user-002@example.com'),
        );
        const lookup = jest.fn(() => 'active' as const);
        Object.defineProperty(h.activity, 'user-002@example.com', {
          get: lookup,
          configurable: true,
        });
        await expect(
          h.service.approve(
            filed.id,
            'user-009@example.com',
            {},
            { isAdmin: false },
          ),
        ).rejects.toMatchObject({ code: 'NOT_AN_APPROVER' });
        await expect(
          h.service.replace(
            'user-009@example.com',
            {
              groupId: VIEW,
              outgoingUserEmail: 'user-001@example.com',
              incomingUserEmail: 'user-002@example.com',
              reason: 'Team change',
            },
            { isAdmin: false },
          ),
        ).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
        expect(lookup).not.toHaveBeenCalled();
      });

      it('checks eligibility again under the locks, when approving and replacing', async () => {
        const h = await setup();
        const filed = await h.service.createRequest(
          'user-001@example.com',
          grant('user-002@example.com', VIEW_B),
        );
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        // The manager of the groups changes while the account is being looked up.
        const handOver = () =>
          Object.defineProperty(h.activity, 'user-002@example.com', {
            configurable: true,
            get: () =>
              h.store
                .syncManagedGroups(
                  h.cfg.governance.managedGroups.map(g => ({
                    ...g,
                    managerEmail: 'user-008@example.com',
                  })),
                )
                .then(() => 'active'),
          });
        const restore = () =>
          h.store.syncManagedGroups(h.cfg.governance.managedGroups);
        handOver();
        await expect(
          h.service.approve(
            filed.id,
            'manager@example.com',
            {},
            { isAdmin: false },
          ),
        ).rejects.toMatchObject({ code: 'NOT_AN_APPROVER' });
        await restore();
        handOver();
        await expect(
          h.service.replace(
            'manager@example.com',
            {
              groupId: VIEW,
              outgoingUserEmail: 'user-001@example.com',
              incomingUserEmail: 'user-002@example.com',
              reason: 'Team change',
            },
            { isAdmin: false },
          ),
        ).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
      });

      it('records the approval of a request of one’s own during a directory outage', async () => {
        const h = await setup();
        const filed = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com', DEV),
        );
        h.activity['user-001@example.com'] = 'throw';
        const r = await h.service.approve(
          filed.id,
          'approver@example.com',
          {},
          { isAdmin: false },
        );
        expect(r.status).toBe('approved');
        expect(h.members('looker-alpha-developers@example.com')).toEqual([]);
        h.activity['user-001@example.com'] = 'active';
        await h.service.retryApproved();
        expect((await h.store.getRequest(filed.id))!.status).toBe(
          'provisioned',
        );
      });

      it('validates an administrator filing for somebody else like the group manager', async () => {
        const h = await setup({
          activity: { 'user-003@example.com': 'unknown' },
        });
        const asAdmin = (target: string) =>
          h.service.createRequest('admin@example.com', grant(target), {
            isAdmin: true,
          });
        await expect(asAdmin('user-003@example.com')).rejects.toMatchObject({
          code: 'UPSTREAM_UNAVAILABLE',
        });
        expect((await asAdmin('user-001@example.com')).status).toBe(
          'provisioned',
        );
        await expect(asAdmin('user-001@example.com')).rejects.toMatchObject({
          code: 'ALREADY_MEMBER',
        });
      });

      it('keeps one account to one seat per group across approvals', async () => {
        const h = await setup({ devSeatCap: 1 });
        const approve = (id: string) =>
          h.service.approve(id, 'approver@example.com', {}, { isAdmin: false });
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        const again = await h.service.createRequest(
          'user-009@example.com',
          grant('user-001@example.com'),
        );
        expect(again.status).toBe('pending_approval');
        await expect(approve(again.id)).rejects.toMatchObject({
          code: 'ALREADY_MEMBER',
        });
        // Two requests of two people for one account take one seat, never two.
        const one = await h.service.createRequest(
          'user-009@example.com',
          grant('user-002@example.com', DEV),
        );
        const two = await h.service.createRequest(
          'user-008@example.com',
          grant('user-002@example.com', DEV),
        );
        h.setShadowMode(true);
        expect((await approve(one.id)).status).toBe('approved');
        await expect(approve(two.id)).rejects.toMatchObject({
          code: 'DUPLICATE_REQUEST',
        });
        expect(
          (await h.store.listRequests({ groupIds: [DEV] })).map(r => r.status),
        ).toEqual(['approved', 'pending_approval']);
      });

      it('refuses an account outside the allowed e-mail domains', async () => {
        const h = await setup({ allowedUserEmailDomains: ['example.com'] });
        await expect(
          h.service.createRequest(
            'manager@example.com',
            grant('stranger@elsewhere.test'),
          ),
        ).rejects.toMatchObject({
          code: 'USER_DOMAIN_NOT_ALLOWED',
          status: 403,
        });
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([]);
      });
    });

    describe('revocation', () => {
      it('refuses a revocation of someone else by a non-manager', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        await expect(
          h.service.createRequest(
            'user-009@example.com',
            revoke(VIEW, 'user-001@example.com'),
          ),
        ).rejects.toMatchObject({ code: 'NOT_ALLOWED', status: 403 });
      });

      it('keeps a failed revocation open, refuses a second one, and finishes it on retry', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('upstream down'));
        const rv = await h.service.createRequest(
          'user-001@example.com',
          revoke(),
        );
        expect(rv.status).toBe('approved');
        await expect(
          h.service.createRequest('user-001@example.com', revoke()),
        ).rejects.toMatchObject({ code: 'DUPLICATE_REQUEST' });
        expect(await h.service.retryApproved()).toEqual([rv.id]);
        expect((await h.store.getRequest(rv.id))!.status).toBe('revoked');
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([]);
      });
    });

    describe('concurrency (each test pauses one decision inside its locks)', () => {
      it('never gives the last seat twice: a retry waits for a decision in progress', async () => {
        const h = await setup();
        jest
          .spyOn(h.groups, 'addMember')
          .mockRejectedValueOnce(new Error('upstream down'));
        const a = await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        expect(a.status).toBe('approved'); // holds the only seat, unwritten
        const gate = pauseNextDecision();
        const b = h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com'),
        );
        await gate.paused;
        const retry = h.service.retryApproved();
        const first = await Promise.race([
          retry.then(() => 'done'),
          lockWaiter(),
        ]);
        gate.release();
        expect(first).toBe('waiting');
        const [bDone] = await Promise.all([b, retry]);
        expect(bDone.status).toBe('queued');
        expect(await h.store.listSeats({ groupId: VIEW })).toHaveLength(1);
      });

      it('holds the tier cap across groups: a request in another group waits', async () => {
        const h = await setup({ viewerTierCap: 1 });
        const gate = pauseNextDecision();
        const x = h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com', VIEW),
        );
        await gate.paused;
        const y = h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com', VIEW_B),
        );
        const first = await Promise.race([y.then(() => 'done'), lockWaiter()]);
        gate.release();
        expect(first).toBe('waiting');
        const done = await Promise.all([x, y]);
        expect(done.map(r => r.status).sort()).toEqual([
          'provisioned',
          'queued',
        ]);
      });

      it('lets only one of several concurrent identical requests through', async () => {
        const h = await setup();
        const results = await Promise.allSettled(
          Array.from({ length: 5 }, () =>
            h.service.createRequest(
              'user-001@example.com',
              grant('user-001@example.com', DEV),
            ),
          ),
        );
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        for (const r of results.filter(x => x.status === 'rejected')) {
          expect((r as PromiseRejectedResult).reason).toBeInstanceOf(
            AccessError,
          );
          expect((r as PromiseRejectedResult).reason).toMatchObject({
            code: 'DUPLICATE_REQUEST',
          });
        }
      });
    });

    describe('the answer of the rules before a request is sent', () => {
      const me = 'user-001@example.com';

      it('lets a failure that is no answer of the rules through', async () => {
        const h = await setup();
        jest
          .spyOn(h.store, 'transaction')
          .mockRejectedValueOnce(new Error('database down'));
        await expect(h.service.preview(me, VIEW)).rejects.toThrow(
          'database down',
        );
      });

      it('counts the waiting list of the group asked, not of its tier', async () => {
        const h = await setup({ devSeatCap: 0, viewerTierCap: 1 });
        await h.service.createRequest(me, grant(me));
        // One waits in this group; the other group of the tier has its own list.
        await h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com'),
        );
        await expect(
          h.service.preview('user-003@example.com', VIEW),
        ).resolves.toEqual({ outcome: 'queue', queuePosition: 2 });
        await expect(
          h.service.preview('user-003@example.com', VIEW_B),
        ).resolves.toEqual({ outcome: 'queue', queuePosition: 1 });
      });

      it('says what would happen and writes nothing', async () => {
        const h = await setup();
        await expect(h.service.preview(me, VIEW)).resolves.toEqual({
          outcome: 'provision',
        });
        await expect(h.service.preview(me, DEV)).resolves.toEqual({
          outcome: 'pending_approval',
        });
        expect(await h.store.listRequests({})).toEqual([]);
        expect(await h.requestAudit()).toEqual([]);
      });

      it('says the place in the waiting list of a full group', async () => {
        const h = await setup();
        for (const u of ['user-002@example.com', 'user-003@example.com']) {
          await h.service.createRequest(u, grant(u));
        }
        await expect(h.service.preview(me, VIEW)).resolves.toEqual({
          outcome: 'queue',
          queuePosition: 2,
        });
      });

      it('counts the freed seat for the queue first, and a removal as no duplicate', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-002@example.com',
          grant('user-002@example.com'),
        );
        const waiting = await h.service.createRequest(
          'user-003@example.com',
          grant('user-003@example.com'),
        );
        // The seat is free but not yet served: the one waiting gets it before a new request.
        const [seat] = await h.store.listSeats({ groupId: VIEW });
        await h.store.updateMembership(seat.id, { status: 'reclaimed' });
        expect(waiting.status).toBe('queued');
        await expect(h.service.preview(me, VIEW)).resolves.toEqual({
          outcome: 'queue',
          queuePosition: 1,
        });
      });

      it('refuses a second request while one is open, a removal not being one', async () => {
        const h = await setup({ devSeatCap: 0, viewerTierCap: 1 });
        await h.service.createRequest(
          'user-007@example.com',
          grant('user-007@example.com'),
        );
        await h.service.createRequest(me, grant(me));
        await expect(h.service.preview(me, VIEW)).resolves.toEqual({
          outcome: 'refused',
          reason: 'DUPLICATE_REQUEST',
        });
        // An open removal is no duplicate of the access asked for.
        await h.store.insertRequest({
          requestType: 'revoke',
          requesterEmail: 'user-008@example.com',
          targetEmail: 'user-008@example.com',
          groupId: VIEW,
          justification: 'Done',
          status: 'approved',
          createdAt: '2026-01-10T00:00:00.000Z',
        });
        await expect(
          h.service.preview('user-008@example.com', VIEW),
        ).resolves.toMatchObject({ outcome: 'queue' });
      });

      it('gives the refusal the request would get, and a 503 stays a 503', async () => {
        const h = await setup();
        await h.service.createRequest(me, grant(me));
        await expect(h.service.preview(me, VIEW)).resolves.toEqual({
          outcome: 'refused',
          reason: 'ALREADY_MEMBER',
        });
        await expect(h.service.preview(me, 'none')).resolves.toEqual({
          outcome: 'refused',
          reason: 'UNKNOWN_GROUP',
        });
        h.activity[me] = 'throw';
        await expect(h.service.preview(me, DEV)).rejects.toMatchObject({
          status: 503,
        });
      });
    });

    describe('what an actor may decide', () => {
      const no = { isAdmin: false };

      it('lists the waiting requests with the seats used against the cap', async () => {
        const h = await setup({ viewerTierCap: 5 });
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        const filed = await h.service.createRequest(
          'user-009@example.com',
          grant('user-002@example.com'),
        );
        const items = await h.service.approvals('manager@example.com', no);
        expect(items.map(i => [i.request.id, i.group.id, i.seats])).toEqual([
          [filed.id, VIEW, { used: 1, cap: 1, tierUsed: 1, tierCap: 5 }],
        ]);
      });

      it('shows a manager the seats of the whole tier only when the tier has a cap', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        await h.service.createRequest(
          'user-009@example.com',
          grant('user-002@example.com'),
        );
        const seats = async (actor: string) =>
          (await h.service.approvals(actor, no))[0].seats;
        await expect(seats('manager@example.com')).resolves.toEqual({
          used: 1,
          cap: 1,
        });
        await expect(seats('approver@example.com')).resolves.toEqual({
          used: 1,
          cap: 1,
          tierUsed: 1,
        });
      });

      it('counts the seats of the group alone, and drops a group no longer managed', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        await h.service.createRequest(
          'user-009@example.com',
          grant(
            'user-002@example.com',
            'env-a:looker-beta-viewers@example.com',
          ),
        );
        const [item] = await h.service.approvals('approver@example.com', no);
        expect([item.seats.used, item.seats.tierUsed]).toEqual([0, 1]);
        await h.store.syncManagedGroups([]);
        await expect(
          h.service.approvals('approver@example.com', no),
        ).resolves.toEqual([]);
      });

      it('reads a cap of 0 as no cap', async () => {
        const h = await setup({ devSeatCap: 0, viewerTierCap: 0 });
        await h.service.createRequest(
          'user-009@example.com',
          grant('user-002@example.com', DEV),
        );
        const [item] = await h.service.approvals('approver@example.com', no);
        expect(item.seats).toEqual({ used: 0, tierUsed: 0 });
      });

      it('shows the whole tier to an administrator, and to no manager for a tier cap of 0', async () => {
        const h = await setup({ viewerTierCap: 0 });
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        await h.service.createRequest(
          'user-009@example.com',
          grant('user-002@example.com'),
        );
        const [mine] = await h.service.approvals('manager@example.com', no);
        expect(mine.seats).toEqual({ used: 1, cap: 1 });
        const [theirs] = await h.service.approvals('user-005@example.com', {
          isAdmin: true,
        });
        expect(theirs.seats).toEqual({ used: 1, cap: 1, tierUsed: 1 });
      });

      it('lists only what the actor may decide: not their own, not a tier closed to managers', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-009@example.com',
          grant('user-002@example.com', DEV),
        );
        await h.service.createRequest(
          'manager@example.com',
          grant('manager@example.com', DEV),
        );
        const targets = async (actor: string, isAdmin = false) =>
          (await h.service.approvals(actor, { isAdmin })).map(
            i => i.request.targetEmail,
          );
        await expect(targets('manager@example.com')).resolves.toEqual([]);
        await expect(targets('user-005@example.com')).resolves.toEqual([]);
        await expect(targets('approver@example.com')).resolves.toEqual([
          'user-002@example.com',
          'manager@example.com',
        ]);
        await expect(targets('manager@example.com', true)).resolves.toEqual([
          'user-002@example.com',
        ]);
      });
    });

    describe('withdrawing a request', () => {
      const me = 'user-002@example.com';

      it('closes a queued or pending request of one’s own, audited, and renumbers the queue', async () => {
        const h = await setup();
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        const first = await h.service.createRequest(me, grant(me));
        const second = await h.service.createRequest(
          'user-003@example.com',
          grant('user-003@example.com'),
        );
        const gone = await h.service.withdraw(first.id, me);
        expect([gone.status, gone.decisionReason]).toEqual([
          'withdrawn',
          undefined,
        ]);
        expect((await h.store.getRequest(second.id))!.queuePosition).toBe(1);
        expect(await h.requestAudit()).toContainEqual([
          'looker.request.withdraw',
          me,
          'withdrawn',
        ]);
        await expect(h.service.withdraw(first.id, me)).rejects.toMatchObject({
          code: 'NOT_PENDING',
        });
      });

      it('forgets who had approved a request that waited for a seat', async () => {
        const h = await setup({ devSeatCap: 0, viewerTierCap: 1 });
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        const filed = await h.service.createRequest(
          'user-009@example.com',
          grant(me),
        );
        const approved = await h.service.approve(
          filed.id,
          'manager@example.com',
          { comment: 'Fine for me' },
          { isAdmin: false },
        );
        expect(approved.decisionReason).toBe('Fine for me');
        const gone = await h.service.withdraw(filed.id, me);
        expect([gone.status, gone.approverEmail, gone.decisionReason]).toEqual([
          'withdrawn',
          undefined,
          undefined,
        ]);
      });

      it('is for the requester or the account asked for, and for a request still waiting', async () => {
        const h = await setup();
        const filed = await h.service.createRequest(
          'user-009@example.com',
          grant(me),
        );
        await expect(
          h.service.withdraw(filed.id, 'user-005@example.com'),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(h.service.withdraw(filed.id, me)).resolves.toMatchObject({
          status: 'withdrawn',
        });
        const done = await h.service.createRequest(me, grant(me));
        await expect(h.service.withdraw(done.id, me)).rejects.toMatchObject({
          code: 'NOT_PENDING',
        });
      });
    });

    describe('replacement', () => {
      async function withMember(opts: Opts = {}) {
        const h = await setup(opts);
        await h.service.createRequest(
          'user-001@example.com',
          grant('user-001@example.com'),
        );
        return h;
      }
      const body = {
        groupId: VIEW,
        outgoingUserEmail: 'user-001@example.com',
        incomingUserEmail: 'user-002@example.com',
        reason: 'Team change',
      };
      const manager = 'manager@example.com';
      const ctx = { isAdmin: false };

      it('adds the incoming user, then removes the outgoing one, in the same seat', async () => {
        const h = await withMember();
        const add = jest.spyOn(h.groups, 'addMember');
        const remove = jest.spyOn(h.groups, 'removeMember');
        const r = await h.service.replace(manager, body, ctx);
        expect(r.status).toBe('provisioned');
        expect(add.mock.invocationCallOrder[0]).toBeLessThan(
          remove.mock.invocationCallOrder[0],
        );
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([
          'user-002@example.com',
        ]);
        expect(
          await h.store.getSeat(VIEW, 'user-001@example.com'),
        ).toBeUndefined();
        expect(
          await h.store.getSeat(VIEW, 'user-002@example.com'),
        ).toBeDefined();
      });

      it('fails a replacement whose incoming add is refused for good, and keeps the outgoing user seated', async () => {
        const h = await withMember();
        const add = jest
          .spyOn(h.groups, 'addMember')
          .mockRejectedValueOnce(
            new GcpCoreError('INVALID_REQUEST', 'not a valid e-mail address'),
          );
        const remove = jest.spyOn(h.groups, 'removeMember');
        const r = await h.service.replace(manager, body, ctx);
        expect([r.status, r.decisionReason]).toEqual([
          'failed',
          'TARGET_REFUSED',
        ]);
        expect(remove).not.toHaveBeenCalled();
        expect(await h.service.retryApproved()).toEqual([]);
        expect(add).toHaveBeenCalledTimes(1);
        expect(
          await h.store.getSeat(VIEW, 'user-001@example.com'),
        ).toBeDefined();
      });

      it('retries a failed removal of the outgoing user until it is written', async () => {
        const h = await withMember();
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('upstream down'));
        const r = await h.service.replace(manager, body, ctx);
        expect(r.status).toBe('provisioned');
        const flag = await knex(LOOKER_TABLES.audit).where(
          'action',
          'looker.replacement.remove_failed',
        );
        expect(flag.map(x => x.target)).toEqual(['user-001@example.com']);
        expect(await h.service.retryApproved()).toHaveLength(1);
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([
          'user-002@example.com',
        ]);
        expect(
          await h.store.getSeat(VIEW, 'user-001@example.com'),
        ).toBeUndefined();
      });

      it('ends a replacement whose outgoing removal is refused for good: replacement provisioned, removal failed, outgoing seat released', async () => {
        const h = await withMember();
        const remove = jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValue(
            new GcpCoreError('INVALID_REQUEST', 'not a valid e-mail address'),
          );
        const r = await h.service.replace(manager, body, ctx);
        expect(r.status).toBe('provisioned');
        const removal = (
          await h.store.listRequests({ targetEmail: 'user-001@example.com' })
        ).find(x => x.requestType === 'revoke');
        expect([removal?.status, removal?.decisionReason]).toEqual([
          'failed',
          'TARGET_REFUSED',
        ]);
        expect(await h.service.retryApproved()).toEqual([]);
        expect(remove).toHaveBeenCalledTimes(1);
        // Terminal, not "retried until written": no remove_failed flag.
        expect(
          await knex(LOOKER_TABLES.audit).where(
            'action',
            'looker.replacement.remove_failed',
          ),
        ).toEqual([]);
        expect(
          await h.store.getSeat(VIEW, 'user-001@example.com'),
        ).toBeUndefined();
        expect(
          await h.store.getSeat(VIEW, 'user-002@example.com'),
        ).toBeDefined();
        expect(h.logger.warn).toHaveBeenCalledWith(
          `Request ${
            removal!.id
          }: Cloud Identity refused the revoke for good (INVALID_REQUEST); request failed, seat released; the account may still be in the group: remove it by hand`,
        );
      });

      it('accepts the same replacement once', async () => {
        const h = await withMember({ shadowMode: false });
        jest
          .spyOn(h.groups, 'addMember')
          .mockRejectedValueOnce(new Error('upstream down'));
        const first = await h.service.replace(manager, body, ctx);
        expect(first.status).toBe('approved');
        await expect(
          h.service.replace(manager, body, ctx),
        ).rejects.toMatchObject({ code: 'DUPLICATE_REQUEST' });
      });

      it('re-validates on retry: never over the cap after the outgoing user left', async () => {
        const h = await withMember();
        jest
          .spyOn(h.groups, 'addMember')
          .mockRejectedValueOnce(new Error('upstream down'));
        const rep = await h.service.replace(manager, body, ctx);
        expect(rep.status).toBe('approved');
        await h.service.createRequest('user-001@example.com', revoke());
        await h.service.createRequest(
          'user-003@example.com',
          grant('user-003@example.com'),
        );
        await h.service.retryApproved();
        expect(await h.store.getRequest(rep.id)).toMatchObject({
          status: 'rejected',
          decisionReason: 'NOT_A_MEMBER',
        });
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([
          'user-003@example.com',
        ]);
      });

      it('never over the cap when the outgoing user leaves while the incoming add is in flight, queue non-empty', async () => {
        const h = await withMember();
        const queued = await h.service.createRequest(
          'user-003@example.com',
          grant('user-003@example.com'),
        );
        expect(queued.status).toBe('queued');
        // Hold the Cloud Identity add of the incoming user until the outgoing user has revoked.
        let release!: () => void;
        const gate = new Promise<void>(r => {
          release = r;
        });
        let reached!: () => void;
        const inFlight = new Promise<void>(r => {
          reached = r;
        });
        const realAdd = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementation(async (group: string, email: string) => {
            if (email === 'user-002@example.com') {
              reached();
              await gate;
            }
            return realAdd(group, email);
          });
        const rep = h.service.replace(manager, body, ctx);
        await inFlight;
        const left = await h.service.createRequest(
          'user-001@example.com',
          revoke(),
        );
        expect(left.status).toBe('revoked');
        expect((await h.store.getRequest(queued.id))!.status).toBe(
          'provisioned',
        );
        release();
        const done = await rep;
        expect(done).toMatchObject({
          status: 'rejected',
          decisionReason: 'NOT_A_MEMBER',
        });
        await h.service.retryApproved();
        expect(
          (await h.store.listSeats({ groupId: VIEW })).map(s => s.userEmail),
        ).toEqual(['user-003@example.com']);
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([
          'user-003@example.com',
        ]);
        expect(await h.store.listRequests({ statuses: ['approved'] })).toEqual(
          [],
        );
      });

      it('undoes the incoming add on retry when the first undo failed', async () => {
        const h = await withMember();
        let release!: () => void;
        const gate = new Promise<void>(r => {
          release = r;
        });
        let reached!: () => void;
        const inFlight = new Promise<void>(r => {
          reached = r;
        });
        const realAdd = h.groups.addMember.bind(h.groups);
        jest
          .spyOn(h.groups, 'addMember')
          .mockImplementation(async (group: string, email: string) => {
            if (email === 'user-002@example.com') {
              reached();
              await gate;
            }
            return realAdd(group, email);
          });
        const rep = h.service.replace(manager, body, ctx);
        await inFlight;
        await h.service.createRequest('user-001@example.com', revoke());
        await h.service.createRequest(
          'user-003@example.com',
          grant('user-003@example.com'),
        );
        jest
          .spyOn(h.groups, 'removeMember')
          .mockRejectedValueOnce(new Error('upstream down'));
        release();
        expect((await rep).status).toBe('rejected');
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([
          'user-002@example.com',
          'user-003@example.com',
        ]);
        const flag = await knex(LOOKER_TABLES.audit).where(
          'action',
          'looker.replacement.undo_failed',
        );
        expect(flag.map(x => x.target)).toEqual(['user-002@example.com']);
        await h.service.retryApproved();
        expect(h.members('looker-alpha-viewers@example.com')).toEqual([
          'user-003@example.com',
        ]);
        expect(
          (await h.store.listSeats({ groupId: VIEW })).map(s => s.userEmail),
        ).toEqual(['user-003@example.com']);
      });

      it('is not held up by a request somebody filed for a member of the group', async () => {
        const h = await withMember();
        await h.service.createRequest(
          'user-009@example.com',
          grant(body.outgoingUserEmail),
        );
        await expect(
          h.service.replace(manager, body, ctx),
        ).resolves.toMatchObject({ status: 'provisioned' });
      });

      it('checks who asks before answering about the incoming user', async () => {
        const h = await withMember({
          activity: { 'user-002@example.com': 'unknown' },
        });
        await expect(
          h.service.replace('user-009@example.com', body, ctx),
        ).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
      });

      it('answers 503 when the directory cannot confirm the incoming user', async () => {
        const h = await withMember({
          activity: { 'user-002@example.com': 'unknown' },
        });
        await expect(
          h.service.replace(manager, body, ctx),
        ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', status: 503 });
      });

      it.each([
        ['a non-manager', 'user-009@example.com', {}, 'NOT_ALLOWED'],
        [
          'an inactive incoming user',
          manager,
          { activity: { 'user-002@example.com': 'inactive' as const } },
          'INCOMING_INACTIVE',
        ],
      ])('refuses %s', async (_n, actor, opts, code) => {
        const h = await withMember(opts);
        await expect(h.service.replace(actor, body, ctx)).rejects.toMatchObject(
          {
            code,
          },
        );
      });
    });
  },
);
