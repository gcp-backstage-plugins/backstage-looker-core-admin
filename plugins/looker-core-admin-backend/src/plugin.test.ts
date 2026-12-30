import {
  mockCredentials,
  mockServices,
  startTestBackend,
  TestDatabases,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import request from 'supertest';
import { createServiceFactory } from '@backstage/backend-plugin-api';
import {
  createSimulatedCloudIdentityGroupsClient,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { LookerStore } from './database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from './database/migrations';
import { activityFor, lookerCoreAdminPlugin, providerProblems } from './plugin';
import { readLookerCoreAdminConfig } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

const validSection = {
  environments: [
    {
      id: 'dev',
      name: 'Dev',
      lookerBaseUrl: 'https://looker.example.com',
      authentication: 'google-oauth',
    },
  ],
  tiers: { viewer: {} },
  governance: {
    managedGroups: [
      {
        env: 'dev',
        domain: 'domain-alpha',
        roleTier: 'viewer',
        groupEmail: 'looker-alpha-viewers@example.com',
        preApproved: true,
      },
    ],
  },
};

const userEntity = {
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'User',
  metadata: { name: 'user-001', namespace: 'default' },
  spec: { profile: { email: 'User-001@Example.com' }, memberOf: [] },
};

describe('lookerCoreAdminPlugin', () => {
  it('answers GET /api/looker-core-admin/v1/health without credentials', async () => {
    const { server } = await startTestBackend({
      features: [lookerCoreAdminPlugin],
    });

    const res = await request(server).get('/api/looker-core-admin/v1/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('logs one warning and still starts when there is no lookerCoreAdmin section', async () => {
    const logger = mockServices.logger.mock();
    const { server } = await startTestBackend({
      features: [lookerCoreAdminPlugin, logger.factory],
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('lookerCoreAdmin is not configured'),
    );
    const res = await request(server).get('/api/looker-core-admin/v1/health');
    expect(res.status).toBe(200);
  });

  it('refuses to start on an invalid section and logs the key path, never the value', async () => {
    const logger = mockServices.logger.mock();
    const secret = 's3cr3t-value-never-logged';
    const start = startTestBackend({
      features: [
        lookerCoreAdminPlugin,
        logger.factory,
        mockServices.rootConfig.factory({
          data: {
            lookerCoreAdmin: {
              environments: [
                {
                  id: 'dev',
                  name: 'Dev',
                  lookerBaseUrl: 'http://looker.example.com',
                  authentication: 'google-oauth',
                  lookerApi: { clientId: 'id', clientSecret: secret },
                },
              ],
            },
          },
        }),
      ],
    });

    await expect(start).rejects.toThrow(
      'lookerCoreAdmin.environments[0].lookerBaseUrl',
    );
    const logged = JSON.stringify([
      logger.error.mock.calls,
      logger.warn.mock.calls,
      logger.info.mock.calls,
    ]);
    expect(logged).toContain('lookerCoreAdmin.environments[0].lookerBaseUrl');
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('http://looker.example.com');
  });

  describe.each(databases.eachSupportedId())(
    'configured, on %p',
    databaseId => {
      async function start(
        prepare?: (knex: any) => Promise<void>,
        entities: any[] = [userEntity],
        data: Record<string, unknown> = { lookerCoreAdmin: validSection },
        features: any[] = [],
      ) {
        const knex = await databases.init(databaseId);
        await prepare?.(knex);
        const logger = mockServices.logger.mock();
        const backend = await startTestBackend({
          features: [
            lookerCoreAdminPlugin,
            logger.factory,
            mockServices.database.factory({ knex }),
            catalogServiceMock.factory({ entities }),
            mockServices.rootConfig.factory({ data: data as any }),
            ...features,
          ],
        });
        return { ...backend, logger, knex };
      }
      const asUser = {
        Authorization: mockCredentials.user.header('user:default/user-001'),
      };

      it('migrates, seeds the managed groups, reports shadow mode and serves the routes', async () => {
        const { server, logger } = await start();
        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('shadow mode on'),
        );
        const health = await request(server).get(
          '/api/looker-core-admin/v1/health',
        );
        expect([health.status, health.body]).toEqual([200, { status: 'ok' }]);
        const groups = await request(server)
          .get('/api/looker-core-admin/v1/groups')
          .set(asUser);
        expect(groups.status).toBe(200);
        expect(groups.body.items.map((g: any) => g.groupEmail)).toEqual([
          'looker-alpha-viewers@example.com',
        ]);
        // The identity comes from the catalog user's e-mail, lowercased.
        const me = await request(server)
          .get('/api/looker-core-admin/v1/me')
          .set(asUser);
        expect(me.body.email).toBe('user-001@example.com');
      });

      it('says why a signed-in person without a catalog e-mail is refused, unlike an expired session', async () => {
        const nameless = {
          ...userEntity,
          metadata: { name: 'nameless', namespace: 'default' },
          spec: { memberOf: [] },
        };
        const { server } = await start(undefined, [userEntity, nameless]);
        const me = () => request(server).get('/api/looker-core-admin/v1/me');
        const res = await me().set(
          'Authorization',
          mockCredentials.user.header('user:default/nameless'),
        );
        expect([
          res.status,
          res.body.error.code,
          res.body.error.message,
        ]).toEqual([
          401,
          'UNAUTHENTICATED',
          'The signed-in user has no e-mail in the catalog (spec.profile.email)',
        ]);
        // An object, not the list of refused fields that other answers carry.
        expect(res.body.error.details).toEqual({
          userEntityRef: 'user:default/nameless',
        });
        const refused = await me().set('Authorization', 'Bearer expired');
        expect(refused.status).toBe(401);
        expect(refused.body.error.message).not.toContain('spec.profile.email');
      });

      it('creates a request end to end in shadow mode: approved, nothing written', async () => {
        const { server } = await start();
        const res = await request(server)
          .post('/api/looker-core-admin/v1/requests')
          .set(asUser)
          .send({
            requestType: 'grant',
            groupId: 'dev:looker-alpha-viewers@example.com',
            justification: 'Dashboards',
          });
        expect([res.status, res.body.status]).toEqual([201, 'approved']);
      });

      /** Real-looking providers whose clients the test holds: gcp-core is replaced, nothing leaves the process. */
      function liveProviders(coreShadow = false) {
        const groups = createSimulatedCloudIdentityGroupsClient({
          'looker-alpha-viewers@example.com': [],
        });
        const gcpCore = createServiceFactory({
          service: gcpCoreServiceRef,
          deps: {},
          factory: () =>
            ({
              settings: {
                clientsMode: 'google',
                directoryMode: 'http',
                shadowMode: coreShadow,
              },
              clients: { cloudIdentityGroups: groups },
              directory: {
                getAccount: async (email: string) => ({
                  email,
                  activity: 'active',
                  attributes: {},
                }),
              },
            } as any),
        });
        const data = {
          lookerCoreAdmin: {
            ...validSection,
            shadowMode: false,
            providers: {
              cloudIdentity: { mode: 'google' },
              directory: { mode: 'gcp-core' },
            },
          },
        };
        return { groups, data, features: [gcpCore] };
      }

      it('reads no simulated Looker beside real group members', async () => {
        const live = liveProviders();
        const { server, knex } = await start(
          undefined,
          [userEntity],
          live.data,
          live.features,
        );
        await request(server)
          .post('/api/looker-core-admin/v1/admin/sync')
          .set(asUser);
        let run;
        for (let i = 0; i < 100; i++) {
          [run] = await knex(LOOKER_TABLES.jobRuns);
          if (run && run.outcome !== 'running') break;
          await new Promise(r => setTimeout(r, 50));
        }
        const summary =
          typeof run.summary_json === 'string'
            ? JSON.parse(run.summary_json)
            : run.summary_json;
        expect(summary.environments[0]).toMatchObject({ users: 'simulated' });
      });

      it('records its outbound calls in the telemetry table, without any address (#14)', async () => {
        const live = liveProviders();
        const add = live.groups.addMember.bind(live.groups);
        jest
          .spyOn(live.groups, 'addMember')
          .mockRejectedValueOnce(new Error('upstream down'))
          .mockImplementation(add);
        const { server, knex } = await start(
          undefined,
          [userEntity],
          live.data,
          live.features,
        );
        const rows = async () =>
          (await knex(LOOKER_TABLES.telemetry).orderBy('id')).map(
            (r: any) => `${r.origin} ${r.target} ${r.operation} ${r.outcome}`,
          );
        await request(server)
          .post('/api/looker-core-admin/v1/requests')
          .set(asUser)
          .send({
            requestType: 'grant',
            groupId: 'dev:looker-alpha-viewers@example.com',
            justification: 'Dashboards',
          });
        expect(await rows()).toEqual([
          // One look at the account when filing, one before the write.
          'UX directory accounts.get ok',
          'UX directory accounts.get ok',
          'UX cloudidentity memberships.lookup ok',
          'UX cloudidentity memberships.add error',
        ]);

        await request(server)
          .post('/api/looker-core-admin/v1/admin/sync')
          .set(asUser);
        for (let i = 0; i < 100; i++) {
          const [run] = await knex(LOOKER_TABLES.jobRuns);
          if (run && run.outcome !== 'running') break;
          await new Promise(r => setTimeout(r, 50));
        }
        expect((await rows()).slice(4)).toEqual([
          'JOB directory accounts.get ok',
          'JOB cloudidentity memberships.lookup ok',
          'JOB cloudidentity memberships.add ok',
          // Then the read: the members of the group, and the account of each seat.
          'JOB cloudidentity memberships.list ok',
          'JOB directory accounts.get ok',
        ]);
        expect(
          JSON.stringify(await knex(LOOKER_TABLES.telemetry)),
        ).not.toContain('@');
      });

      it('reads nothing of a group while gcpCore.shadowMode refuses the writes', async () => {
        const live = liveProviders(true);
        const lookup = jest.spyOn(live.groups, 'lookupMember');
        const list = jest.spyOn(live.groups, 'listMembers');
        const { server } = await start(
          undefined,
          [userEntity],
          live.data,
          live.features,
        );
        const res = await request(server)
          .post('/api/looker-core-admin/v1/requests')
          .set(asUser)
          .send({
            requestType: 'grant',
            groupId: 'dev:looker-alpha-viewers@example.com',
            justification: 'Dashboards',
          });
        expect(res.status).toBe(201);
        expect(lookup).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
      });

      it.each([
        [true, true],
        [false, false],
      ])(
        'tells the screens what gcpCore.shadowMode %s does to the writes',
        async (core, expected) => {
          const live = liveProviders(core);
          const { server } = await start(
            undefined,
            [userEntity],
            live.data,
            live.features,
          );
          const res = await request(server)
            .get('/api/looker-core-admin/v1/context')
            .set(asUser);
          expect(res.body.shadowMode).toBe(expected);
        },
      );

      it('runs the inactivity job on demand only when on, and writes nothing under gcpCore.shadowMode (#21)', async () => {
        const off = await start();
        const refused = await request(off.server)
          .post('/api/looker-core-admin/v1/admin/activity')
          .set(asUser);
        expect(refused.status).toBe(409);

        const live = liveProviders(true);
        const day = (n: number) => new Date(Date.now() - n * 86_400_000);
        const { server, knex } = await start(
          undefined,
          [userEntity],
          {
            lookerCoreAdmin: {
              ...live.data.lookerCoreAdmin,
              inactivity: {
                enabled: true,
                shadowMode: false,
                maxReclaimShare: 1,
              },
              tiers: {
                viewer: {
                  globalSeatCap: 1,
                  inactivityPolicy: {
                    warn1Days: 30,
                    warn2Days: 45,
                    reclaimDays: 60,
                  },
                },
              },
            },
          },
          live.features,
        );
        await new LookerStore(knex).insertMembership({
          userEmail: 'user-002@example.com',
          groupId: 'dev:looker-alpha-viewers@example.com',
          source: 'portal',
          provisionedAt: day(200).toISOString(),
          lastLoginAt: day(90).toISOString(),
          activityReadAt: day(0).toISOString(),
          warn2SentAt: day(30).toISOString(),
          warning: {
            idleSince: day(90).toISOString(),
            removalNotBefore: day(5).toISOString().slice(0, 10),
            warn2Days: 45,
            reclaimDays: 60,
          },
          status: 'idle_warned',
        });
        // Somebody waits for the only seat of the tier: without that, nothing is taken back.
        await new LookerStore(knex).insertRequest({
          requestType: 'grant',
          requesterEmail: 'user-009@example.com',
          targetEmail: 'user-009@example.com',
          groupId: 'dev:looker-alpha-viewers@example.com',
          justification: 'Dashboards',
          status: 'queued',
          createdAt: day(1).toISOString(),
          queuedAt: day(1).toISOString(),
        });
        const started = await request(server)
          .post('/api/looker-core-admin/v1/admin/activity')
          .set(asUser);
        expect(started.status).toBe(202);
        const store = new LookerStore(knex);
        let run = await store.getJobRun(started.body.jobRunId);
        for (let i = 0; i < 100 && run?.outcome === 'running'; i++) {
          await new Promise(r => setTimeout(r, 50));
          run = await store.getJobRun(started.body.jobRunId);
        }
        expect(run?.summary).toMatchObject({ wouldRemove: 1, removed: 0 });
      });

      it('purges the job runs past their retention, which may name people (#110)', async () => {
        const passes: Array<() => unknown> = [];
        const scheduler = mockServices.scheduler.mock();
        scheduler.scheduleTask.mockImplementation(async task => {
          if (task.id === 'looker-core-admin:telemetry-purge') {
            passes.push(() => task.fn(new AbortController().signal));
          }
        });
        const { knex } = await start(
          undefined,
          [userEntity],
          {
            lookerCoreAdmin: { ...validSection, jobRunRetentionDays: 30 },
          },
          [scheduler.factory],
        );
        await knex(LOOKER_TABLES.jobRuns).del();
        const store = new LookerStore(knex);
        const old = await store.startJobRun('looker-activity', 'schedule');
        const recent = await store.startJobRun('looker-activity', 'schedule');
        await knex(LOOKER_TABLES.jobRuns)
          .where({ id: old })
          .update({ started_at: new Date(Date.now() - 31 * 86_400_000) });
        for (const pass of passes) await pass();
        expect((await store.listJobRuns()).map(r => r.id)).toEqual([recent]);
      });

      it('purges telemetry older than 10 days, and records nothing for simulated providers (#14)', async () => {
        const event = (daysAgo: number, operation: string) => ({
          occurred_at: new Date(Date.now() - daysAgo * 86_400_000),
          target: 'looker',
          operation,
          origin: 'JOB',
          duration_ms: 1,
          outcome: 'ok',
        });
        const { server, knex } = await start(async db => {
          await migrateLatest(db);
          await db(LOOKER_TABLES.telemetry).insert([
            event(11, 'old'),
            event(9, 'recent'),
          ]);
        });
        await request(server)
          .post('/api/looker-core-admin/v1/requests')
          .set(asUser)
          .send({
            requestType: 'grant',
            groupId: 'dev:looker-alpha-viewers@example.com',
            justification: 'Dashboards',
          });
        expect(
          (await knex(LOOKER_TABLES.telemetry)).map((r: any) => r.operation),
        ).toEqual(['recent']);
      });

      it('lets an administrator cancel an approved request through POST /v1/requests/{id}/cancel (#39)', async () => {
        const { server } = await start();
        const created = await request(server)
          .post('/api/looker-core-admin/v1/requests')
          .set(asUser)
          .send({
            requestType: 'grant',
            groupId: 'dev:looker-alpha-viewers@example.com',
            justification: 'Dashboards',
          });
        const cancel = (body: object) =>
          request(server)
            .post(
              `/api/looker-core-admin/v1/requests/${created.body.id}/cancel`,
            )
            .set(asUser)
            .send(body);
        expect((await cancel({})).status).toBe(400);
        const res = await cancel({ reason: 'No longer wanted' });
        expect([res.status, res.body.status, res.body.reason]).toEqual([
          200,
          'rejected',
          'No longer wanted',
        ]);
        expect((await cancel({ reason: 'Again' })).body.error.code).toBe(
          'NOT_APPROVED',
        );
      });

      it('validates a request in the same order for everybody', async () => {
        const users = ['user-001', 'user-002', 'user-003', 'user-004'];
        // Nobody here is an administrator.
        const permissions = mockServices.permissions.mock();
        permissions.authorize.mockImplementation(async requests =>
          requests.map(r => ({
            result:
              r.permission.name === 'looker.admin.manage'
                ? AuthorizeResult.DENY
                : AuthorizeResult.ALLOW,
          })),
        );
        const { server } = await start(
          undefined,
          users.map(name => ({
            ...userEntity,
            metadata: { name, namespace: 'default' },
            spec: {
              profile: { email: `${name}@example.com` },
              memberOf: [],
            },
          })),
          {
            gcpCore: { directory: { mode: 'catalog' } },
            lookerCoreAdmin: {
              ...validSection,
              providers: { directory: { mode: 'catalog' } },
              governance: {
                managedGroups: [
                  {
                    ...validSection.governance.managedGroups[0],
                    managerEmail: 'user-003@example.com',
                  },
                ],
                defaultApprovers: ['user-004@example.com'],
              },
            },
          },
          [permissions.factory],
        );
        const file = async (
          as: string,
          target: string | undefined,
          groupId = 'dev:looker-alpha-viewers@example.com',
        ) => {
          const res = await request(server)
            .post('/api/looker-core-admin/v1/requests')
            .set({
              Authorization: mockCredentials.user.header(`user:default/${as}`),
            })
            .send({
              requestType: 'grant',
              groupId,
              justification: 'Dashboards',
              ...(target ? { targetEmail: `${target}@example.com` } : {}),
            });
          return [res.status, res.body.error?.code ?? res.body.status];
        };
        // user-002 has a request of their own open.
        expect(await file('user-002', undefined)).toEqual([201, 'approved']);

        // The group is validated before the account.
        for (const target of ['user-002', 'nobody']) {
          expect(await file('user-001', target, 'dev:none')).toEqual([
            404,
            'UNKNOWN_GROUP',
          ]);
        }
        // A request filed for somebody else is then pending approval.
        for (const target of ['user-002', 'user-004', 'nobody']) {
          expect(await file('user-001', target)).toEqual([
            201,
            'pending_approval',
          ]);
        }
        // Duplicates, and the account check of the group manager.
        expect(await file('user-002', undefined)).toEqual([
          409,
          'DUPLICATE_REQUEST',
        ]);
        expect(await file('user-003', 'user-002')).toEqual([
          409,
          'DUPLICATE_REQUEST',
        ]);
        expect(await file('user-003', 'somebody-else')).toEqual([
          503,
          'UPSTREAM_UNAVAILABLE',
        ]);
        expect(await file('user-001', 'nobody')).toEqual([
          409,
          'DUPLICATE_REQUEST',
        ]);
      });

      it('schedules the purge of the telemetry once for all instances (#14)', async () => {
        const scheduler = mockServices.scheduler.mock();
        await start(
          undefined,
          [userEntity],
          { lookerCoreAdmin: validSection },
          [scheduler.factory],
        );
        expect(scheduler.scheduleTask).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'looker-core-admin:telemetry-purge',
            scope: 'global',
          }),
        );
      });

      it('schedules the sync on its cron, once for all instances, not at the very start (#20)', async () => {
        const scheduler = mockServices.scheduler.mock();
        await start(
          undefined,
          [userEntity],
          { lookerCoreAdmin: validSection },
          [scheduler.factory],
        );
        expect(scheduler.scheduleTask).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'looker-core-admin:looker-sync',
            frequency: { cron: '0 */3 * * *' },
            initialDelay: { minutes: 5 },
            scope: 'global',
          }),
        );
      });

      it.each([
        ['http://backstage.example.com/', undefined],
        [undefined, undefined],
      ])(
        'gives no link unless the app is on HTTPS (%s)',
        async (baseUrl, link) => {
          const live = liveProviders();
          const send = jest.fn(async () => ({ status: 'sent', provider: 'x' }));
          const passes: Array<() => unknown> = [];
          const scheduler = mockServices.scheduler.mock();
          scheduler.scheduleTask.mockImplementation(async task => {
            if (task.id === 'looker-core-admin:notifications') {
              passes.push(() => task.fn(new AbortController().signal));
            }
          });
          const gcpCore = createServiceFactory({
            service: gcpCoreServiceRef,
            deps: {},
            factory: () =>
              ({
                settings: { clientsMode: 'google', directoryMode: 'http' },
                clients: { cloudIdentityGroups: live.groups },
                directory: {
                  getAccount: async (email: string) => ({
                    email,
                    activity: 'active',
                    attributes: {},
                  }),
                },
                notifications: { id: 'x', send },
              } as any),
          });
          const { server } = await start(
            undefined,
            [userEntity],
            { ...live.data, ...(baseUrl ? { app: { baseUrl } } : {}) },
            [gcpCore, scheduler.factory],
          );
          await request(server)
            .post('/api/looker-core-admin/v1/requests')
            .set(asUser)
            .send({
              requestType: 'grant',
              groupId: 'dev:looker-alpha-viewers@example.com',
              justification: 'Dashboards',
            });
          for (const pass of passes) await pass();
          expect(send).toHaveBeenCalledWith(expect.objectContaining({ link }));
        },
      );

      it.each([
        [true, 1],
        [false, 0],
      ])(
        'says at start that nothing is sent in shadow mode (%s)',
        async (shadowMode, times) => {
          const live = liveProviders();
          const { logger } = await start(
            undefined,
            [userEntity],
            {
              ...live.data,
              lookerCoreAdmin: { ...live.data.lookerCoreAdmin, shadowMode },
            },
            live.features,
          );
          expect(
            logger.info.mock.calls.filter(([m]) =>
              String(m).startsWith('Shadow mode: no e-mail is sent'),
            ),
          ).toHaveLength(times);
        },
      );

      it('mails the requester through gcp-core at the next pass, with a link to the page (#17)', async () => {
        const live = liveProviders();
        const send = jest.fn(async () => ({ status: 'sent', provider: 'x' }));
        const passes: Array<() => unknown> = [];
        const scheduler = mockServices.scheduler.mock();
        scheduler.scheduleTask.mockImplementation(async task => {
          if (task.id === 'looker-core-admin:notifications') {
            passes.push(() => task.fn(new AbortController().signal));
          }
        });
        const gcpCore = createServiceFactory({
          service: gcpCoreServiceRef,
          deps: {},
          factory: () =>
            ({
              settings: { clientsMode: 'google', directoryMode: 'http' },
              clients: { cloudIdentityGroups: live.groups },
              directory: {
                getAccount: async (email: string) => ({
                  email,
                  activity: 'active',
                  attributes: {},
                }),
              },
              notifications: { id: 'x', send },
            } as any),
        });
        const { server } = await start(
          undefined,
          [userEntity],
          { ...live.data, app: { baseUrl: 'https://backstage.example.com/' } },
          [gcpCore, scheduler.factory],
        );
        await request(server)
          .post('/api/looker-core-admin/v1/requests')
          .set(asUser)
          .send({
            requestType: 'grant',
            groupId: 'dev:looker-alpha-viewers@example.com',
            justification: 'Dashboards',
          });
        for (const pass of passes) await pass();
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            to: ['user-001@example.com'],
            topic: 'looker.requestApproved',
            link: 'https://backstage.example.com/looker-core',
          }),
        );
      });

      it('refuses a catalog e-mail outside the suite format and logs the address once, from the identity resolver', async () => {
        const { server, logger } = await start(undefined, [
          {
            ...userEntity,
            spec: { profile: { email: 'x-@example.com' }, memberOf: [] },
          },
        ]);
        for (let i = 0; i < 2; i++) {
          const res = await request(server)
            .get('/api/looker-core-admin/v1/me')
            .set(asUser);
          expect(res.status).toBe(401);
          expect(res.body.error.code).toBe('UNAUTHENTICATED');
        }
        const refused = logger.warn.mock.calls.filter(([message]) =>
          String(message).includes(
            "an e-mail outside the suite's e-mail format was ignored",
          ),
        );
        expect(refused).toHaveLength(1);
        expect(refused[0][1]).toMatchObject({ source: 'identity' });
      });

      it('schedules the inactivity job only when it is switched on (#21)', async () => {
        const scheduled = async (inactivity?: object) => {
          const scheduler = mockServices.scheduler.mock();
          await start(
            undefined,
            [userEntity],
            { lookerCoreAdmin: { ...validSection, inactivity } },
            [scheduler.factory],
          );
          return scheduler.scheduleTask.mock.calls.map(c => c[0].id);
        };
        expect(await scheduled()).not.toContain(
          'looker-core-admin:looker-activity',
        );
        expect(await scheduled({ enabled: true })).toContain(
          'looker-core-admin:looker-activity',
        );
      });

      it('answers 401 without credentials on every route but health', async () => {
        const { server } = await start();
        const res = await request(server)
          .get('/api/looker-core-admin/v1/me')
          .set('Authorization', mockCredentials.none.header());
        expect(res.status).toBe(401);
      });

      it('starts degraded on a database that holds a migration it does not know, as the playbook says', async () => {
        const { server } = await start(
          async knex => {
            await migrateLatest(knex);
            await knex('looker_knex_migrations').insert({
              name: '29990101000000_of_a_newer_version',
              batch: 99,
              migration_time: new Date(),
            });
          },
          [userEntity],
          { lookerCoreAdmin: validSection },
        );
        const health = await request(server).get(
          '/api/looker-core-admin/v1/health',
        );
        expect([health.status, health.body]).toEqual([
          503,
          { status: 'degraded' },
        ]);
      });

      it('reports degraded health and refuses writes when the migrations fail', async () => {
        const scheduler = mockServices.scheduler.mock();
        const { server, logger } = await start(
          async knex => {
            // A table in the way of the first migration.
            await knex.schema.createTable('looker_managed_groups', (t: any) => {
              t.integer('x');
            });
          },
          [userEntity],
          { lookerCoreAdmin: validSection },
          [scheduler.factory],
        );
        expect(
          scheduler.scheduleTask.mock.calls.map(c => c[0].id),
        ).not.toContain('looker-core-admin:looker-sync');
        expect(
          scheduler.scheduleTask.mock.calls.map(c => c[0].id),
        ).not.toContain('looker-core-admin:notifications');
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('migrations failed'),
        );
        const health = await request(server).get(
          '/api/looker-core-admin/v1/health',
        );
        expect([health.status, health.body]).toEqual([
          503,
          { status: 'degraded' },
        ]);
        const res = await request(server)
          .post('/api/looker-core-admin/v1/requests')
          .set(asUser)
          .send({
            requestType: 'grant',
            groupId: 'dev:looker-alpha-viewers@example.com',
            justification: 'Dashboards',
          });
        expect([res.status, res.body.error?.code]).toEqual([
          503,
          'UPSTREAM_UNAVAILABLE',
        ]);
      });
    },
  );

  it('refuses to start on an instance that does not sign in with Google OAuth, saying why', async () => {
    const logger = mockServices.logger.mock();
    const start = startTestBackend({
      features: [
        lookerCoreAdminPlugin,
        logger.factory,
        mockServices.rootConfig.factory({
          data: {
            lookerCoreAdmin: {
              ...validSection,
              environments: [
                {
                  ...validSection.environments[0],
                  authentication: 'workforce-identity',
                },
              ],
            },
          },
        }),
      ],
    });
    await expect(start).rejects.toThrow(
      'lookerCoreAdmin.environments[0].authentication',
    );
    expect(JSON.stringify(logger.error.mock.calls)).toContain(
      'only google-oauth is supported in v1',
    );
  });

  it('refuses to start live writes on gcp-core simulated clients, logging keys only', async () => {
    const logger = mockServices.logger.mock();
    const start = startTestBackend({
      features: [
        lookerCoreAdminPlugin,
        logger.factory,
        mockServices.rootConfig.factory({
          data: {
            lookerCoreAdmin: {
              ...validSection,
              shadowMode: false,
              providers: {
                cloudIdentity: { mode: 'google' },
                directory: { mode: 'gcp-core' },
              },
            },
          },
        }),
      ],
    });
    await expect(start).rejects.toThrow('provider configuration');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('gcpCore.clients.mode is simulated'),
    );
  });
});

describe('providerProblems', () => {
  const cfg = (extra: Record<string, unknown>) => {
    const r = readLookerCoreAdminConfig(
      { ...validSection, ...extra },
      { production: false },
    );
    if (!r.configured || !r.config) throw new Error(JSON.stringify(r));
    return r.config;
  };
  const settings = (clientsMode: string, directoryMode: string) =>
    ({ settings: { clientsMode, directoryMode } } as any);

  it.each([
    // [extra config, gcp-core clients, gcp-core directory, expected key in the problem or none]
    [
      {
        shadowMode: false,
        providers: {
          cloudIdentity: { mode: 'google' },
          directory: { mode: 'gcp-core' },
        },
      },
      'simulated',
      'http',
      'gcpCore.clients.mode',
    ],
    [
      {
        shadowMode: false,
        providers: {
          cloudIdentity: { mode: 'google' },
          directory: { mode: 'gcp-core' },
        },
      },
      'google',
      'http',
      undefined,
    ],
    [
      { shadowMode: true, providers: { cloudIdentity: { mode: 'google' } } },
      'simulated',
      'simulated',
      undefined,
    ],
    [
      { providers: { directory: { mode: 'catalog' } } },
      'simulated',
      'http',
      'set gcpCore.directory.mode to catalog',
    ],
    [
      { providers: { directory: { mode: 'catalog' } } },
      'simulated',
      'catalog',
      undefined,
    ],
    [
      { providers: { directory: { mode: 'gcp-core' } } },
      'simulated',
      'simulated',
      'every real account would be unknown',
    ],
    [
      { providers: { directory: { mode: 'gcp-core' } } },
      'simulated',
      'http',
      undefined,
    ],
  ] as const)(
    '%j with gcp-core %s/%s -> %s',
    (extra, clients, directory, expected) => {
      const problems = providerProblems(
        cfg(extra),
        settings(clients, directory),
      );
      expect(problems).toHaveLength(expected === undefined ? 0 : 1);
      expect(problems.join('\n')).toContain(expected ?? '');
    },
  );
});

describe('activityFor', () => {
  const cfg = (() => {
    const r = readLookerCoreAdminConfig(
      { ...validSection, providers: { directory: { mode: 'gcp-core' } } },
      { production: false },
    );
    if (!r.configured || !r.config) throw new Error(JSON.stringify(r));
    return r.config;
  })();
  const gcpCoreWith = (getAccount: (email: string) => Promise<unknown>) =>
    ({ directory: { getAccount } } as any);

  it.each([
    ['active', 'active'],
    ['inactive', 'inactive'],
    // gcp-core names the account but cannot say (an unlisted status): never reduced to inactive.
    ['unknown', 'unknown'],
  ] as const)(
    'passes the activity %s of a named account through as %s',
    async (activity, expected) => {
      const of = activityFor(
        cfg,
        gcpCoreWith(async email => ({ email, activity, attributes: {} })),
      );
      await expect(of('user-001@example.com')).resolves.toBe(expected);
    },
  );

  it.each([
    ['http', 1],
    // The catalog is read inside Backstage: no call leaves it.
    ['catalog', 0],
  ])(
    'records a lookup of the %s directory %i time(s)',
    async (directoryMode, times) => {
      const track = jest.fn(async (_call: unknown, fn: () => unknown) => fn());
      const of = activityFor(
        cfg,
        {
          settings: { directoryMode },
          directory: { getAccount: async () => undefined },
        } as any,
        { track } as any,
      );
      await of('user-001@example.com');
      expect(track).toHaveBeenCalledTimes(times);
    },
  );

  it('answers unknown for an account the directory does not know', async () => {
    const of = activityFor(
      cfg,
      gcpCoreWith(async () => undefined),
    );
    await expect(of('user-001@example.com')).resolves.toBe('unknown');
  });

  it('lets a lookup error propagate (the service logs it and treats it as unknown)', async () => {
    const of = activityFor(
      cfg,
      gcpCoreWith(async () => {
        throw new Error('outage');
      }),
    );
    await expect(of('user-001@example.com')).rejects.toThrow('outage');
  });
});
