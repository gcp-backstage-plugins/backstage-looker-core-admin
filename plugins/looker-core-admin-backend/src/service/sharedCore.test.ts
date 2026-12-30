import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import {
  createGcpCoreService,
  createInMemoryAuditLog,
  createSimulatedAuth,
  type FetchLike,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { readLookerCoreAdminConfig } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { Knex } from 'knex';
import { createLookerAuditLog } from '../database/auditLog';
import { LookerStore } from '../database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from '../database/migrations';
import { AccessService } from './AccessService';
import { createMembershipWriter } from './membershipWriter';

// The plugin's writes through the REAL gcp-core service and its built-in Google Cloud Identity client, with only
// the transport faked: what reaches Google and what each audit log records, under both shadow switches.

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

const GROUP = 'looker-alpha-viewers@example.com';
const VIEW = `env-a:${GROUP}`;
const USER = 'user-001@example.com';

function fakeGoogle() {
  const writes: string[] = [];
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    if (init.method !== 'GET') writes.push(init.method);
    const body = url.includes('groups:lookup')
      ? { name: 'groups/g1' }
      : { name: 'groups/g1/memberships/m1' };
    return { status: 200, ok: true, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls, writes };
}

describe.each(databases.eachSupportedId())(
  'writes through the shared gcp-core service on %p',
  databaseId => {
    let knex: Knex;
    beforeAll(async () => {
      knex = await databases.init(databaseId);
      await migrateLatest(knex);
    });
    beforeEach(async () => {
      for (const t of [
        LOOKER_TABLES.memberships,
        LOOKER_TABLES.requests,
        LOOKER_TABLES.groups,
        LOOKER_TABLES.audit,
      ]) {
        await knex(t).del();
      }
    });

    /** The plugin with `lookerCoreAdmin.shadowMode: false` on a gcp-core whose own switch is `coreShadow`. */
    async function setup(coreShadow: boolean) {
      const r = readLookerCoreAdminConfig(
        {
          shadowMode: false,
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
          tiers: { viewer: {} },
          governance: {
            defaultApprovers: ['approver@example.com'],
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
      const cfg = r.config;
      const google = fakeGoogle();
      const coreAudit = createInMemoryAuditLog();
      const core = createGcpCoreService({
        config: mockServices.rootConfig({
          data: {
            gcpCore: { shadowMode: coreShadow, clients: { mode: 'google' } },
          },
        }),
        logger: mockServices.logger.mock(),
        fetch: google.fetch,
        overrides: {
          auth: createSimulatedAuth(),
          audit: coreAudit,
        },
      });
      const store = new LookerStore(knex);
      await store.syncManagedGroups(cfg.governance.managedGroups);
      const service = new AccessService({
        stillUnused: async () => 'unused',
        store,
        writer: createMembershipWriter({
          groupsClient: core.clients.cloudIdentityGroups,
          audit: createLookerAuditLog(knex),
          logger: mockServices.logger.mock(),
          shadowModeFor: env =>
            cfg.environments.find(e => e.id === env)!.shadowMode,
          getGroup: id => store.getGroup(id),
          writesRefused: core.settings.shadowMode,
        }),
        config: cfg,
        activityOf: async () => 'active',
        logger: mockServices.logger.mock(),
      });
      const membershipAudit = async () =>
        (
          await knex(LOOKER_TABLES.audit)
            .where('action', 'like', 'looker.membership.%')
            .orderBy('id')
        ).map(row => [
          row.action,
          row.dry_run,
          row.details_json.outcome,
          row.details_json.error,
        ]);
      const grant = () =>
        service.createRequest(USER, {
          requestType: 'grant',
          groupId: VIEW,
          targetEmail: USER,
          justification: 'Quarterly dashboards',
        });
      const revoke = () =>
        service.createRequest(USER, {
          requestType: 'revoke',
          groupId: VIEW,
          justification: 'No longer needed',
        });
      return { store, google, coreAudit, membershipAudit, grant, revoke };
    }

    it('with both switches off, writes once and records the plugin rows, one before a removal leaves', async () => {
      const h = await setup(false);

      expect((await h.grant()).status).toBe('provisioned');
      expect(h.google.writes).toEqual(['POST']);
      expect((await h.revoke()).status).toBe('revoked');
      expect(h.google.writes).toEqual(['POST', 'DELETE']);

      expect(await h.membershipAudit()).toEqual([
        ['looker.membership.add', false, 'executed', undefined],
        ['looker.membership.remove_sending', false, 'sending', undefined],
        ['looker.membership.remove', false, 'executed', undefined],
      ]);
      expect(h.coreAudit.entries).toEqual([]);
    });

    it('with gcp-core shadow on and the plugin off, sends nothing for an add and records no execution', async () => {
      const h = await setup(true);

      expect((await h.grant()).status).toBe('approved');

      expect(h.google.calls).toEqual([]);
      expect(await h.store.getSeat(VIEW, USER)).toBeUndefined();
      expect(await h.membershipAudit()).toEqual([
        ['looker.membership.add', false, 'failed', 'CONFIG_INVALID'],
      ]);
      expect(h.coreAudit.entries).toEqual([]);
    });

    it('with gcp-core shadow on and the plugin off, sends nothing for a removal and keeps the seat', async () => {
      await (await setup(false)).grant();
      await knex(LOOKER_TABLES.audit).del();
      const h = await setup(true);

      expect((await h.revoke()).status).toBe('approved');

      expect(h.google.calls).toEqual([]);
      expect(await h.store.getSeat(VIEW, USER)).toMatchObject({
        status: 'active',
      });
      expect(await h.membershipAudit()).toEqual([
        ['looker.membership.remove', false, 'failed', 'CONFIG_INVALID'],
      ]);
      expect(h.coreAudit.entries).toEqual([]);
    });
  },
);
