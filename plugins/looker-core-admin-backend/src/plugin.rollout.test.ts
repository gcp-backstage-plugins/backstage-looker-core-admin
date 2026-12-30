/**
 * The playbook's "Switching it on, step by step" (HOW_TO_INTEGRATE.md), followed against the started plugin as a new
 * adopter would: the same switches, routes and jobs. Looker, Google and mail are simulated. Days pass by moving every
 * stored and Looker date back.
 */
import { createServiceFactory } from '@backstage/backend-plugin-api';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
  TestDatabases,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import {
  createSimulatedCloudIdentityGroupsClient,
  gcpCoreServiceRef,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Knex } from 'knex';
import request from 'supertest';
import { LOOKER_TABLES } from './database/migrations';
import { lookerCoreAdminPlugin } from './plugin';

const DAY = 86_400_000;
const who = (n: number) => `user-00${n}@example.com`;
const MANAGER = 'manager@example.com';
const VIEWERS = 'looker-alpha-viewers@example.com';
const PILOT = 'looker-pilot@example.com';
const id = (group: string) => `prod:${group}`;

/** What Looker knows: the last sign-in of each account. */
const mockLooker: Record<string, number> = {};
jest.mock('./looker/liveClient', () => ({
  createLiveLookerApiClient: () => ({
    listUsers: async () =>
      Object.entries(mockLooker).map(([email, login]) => ({
        id: email,
        email,
        isDisabled: false,
        isServiceAccount: false,
        roleIds: [],
        groupIds: [],
        lastLoginAt: new Date(login).toISOString(),
      })),
    runSystemActivityQuery: async () =>
      Object.entries(mockLooker).map(([email, login]) => ({
        'u.email': email,
        'u.login': new Date(login).toISOString(),
        'u.query': null,
        'h.count': 0,
      })),
    listRoles: async () => [],
    listRoleGroupIds: async () => [],
    listGroups: async () => [],
  }),
}));

jest.setTimeout(120_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

describe.each(databases.eachSupportedId())(
  'switching the inactivity on, on %p',
  databaseId => {
    it('follows the four steps of the playbook, then turns it off', async () => {
      const knex: Knex = await databases.init(databaseId);
      const groups = createSimulatedCloudIdentityGroupsClient({
        [VIEWERS]: [],
        [PILOT]: [],
      });
      const mails: Array<{ to: string; subject: string }> = [];
      const delays = (warn1: number, warn2: number, reclaim: number) => ({
        inactivityPolicy: {
          warn1Days: warn1,
          warn2Days: warn2,
          reclaimDays: reclaim,
        },
      });

      /** The plugin started (again) with `inactivity` and the tiers as they are at this step. */
      async function start(
        inactivity: object,
        tiers: Record<string, object>,
        pilotCap?: number,
      ) {
        const tasks = new Map<string, () => Promise<void>>();
        const scheduler = mockServices.scheduler.mock();
        scheduler.scheduleTask.mockImplementation(async task => {
          tasks.set(task.id, () =>
            Promise.resolve(task.fn(new AbortController().signal)),
          );
        });
        const gcpCore = createServiceFactory({
          service: gcpCoreServiceRef,
          deps: {},
          factory: () =>
            ({
              settings: {
                clientsMode: 'google',
                directoryMode: 'http',
                shadowMode: false,
              },
              clients: { cloudIdentityGroups: groups },
              directory: {
                getAccount: async (email: string) => ({
                  email,
                  activity: 'active',
                  attributes: {},
                }),
              },
              notifications: {
                id: 'x',
                send: async (m: { to: string[]; subject: string }) => {
                  mails.push({ to: m.to[0], subject: m.subject });
                  return { status: 'sent', provider: 'x' };
                },
              },
            } as any),
        });
        const backend = await startTestBackend({
          features: [
            lookerCoreAdminPlugin,
            gcpCore,
            scheduler.factory,
            mockServices.database.factory({ knex }),
            catalogServiceMock.factory({
              entities: [1, 2, 3, 4, 5, 6, 7].map(n => ({
                apiVersion: 'backstage.io/v1alpha1',
                kind: 'User',
                metadata: { name: `user-00${n}`, namespace: 'default' },
                spec: { profile: { email: who(n) }, memberOf: [] },
              })),
            }),
            mockServices.rootConfig.factory({
              data: {
                lookerCoreAdmin: {
                  shadowMode: false,
                  environments: [
                    {
                      id: 'prod',
                      name: 'Prod',
                      lookerBaseUrl: 'https://looker.example.com',
                      authentication: 'google-oauth',
                      lookerApi: {
                        clientId: 'test-client',
                        clientSecret: 'test-secret',
                      },
                    },
                  ],
                  providers: {
                    cloudIdentity: { mode: 'google' },
                    directory: { mode: 'gcp-core' },
                    lookerApi: {
                      mode: 'live',
                      activityQuery: {
                        view: 'history',
                        fields: {
                          email: 'u.email',
                          lastLoginAt: 'u.login',
                          lastQueryAt: 'u.query',
                          queries30d: 'h.count',
                          queryDate: 'h.date',
                        },
                      },
                    },
                  },
                  inactivity,
                  tiers,
                  governance: {
                    managedGroups: [
                      {
                        env: 'prod',
                        domain: 'domain-alpha',
                        roleTier: 'viewer',
                        groupEmail: VIEWERS,
                        managerEmail: MANAGER,
                        preApproved: true,
                      },
                      {
                        env: 'prod',
                        domain: 'domain-alpha',
                        roleTier: 'pilot',
                        seatCap: pilotCap,
                        groupEmail: PILOT,
                        managerEmail: MANAGER,
                        preApproved: true,
                      },
                    ],
                  },
                },
              } as any,
            }),
          ],
        });
        const api = '/api/looker-core-admin/v1';
        const as = (n: number) => ({
          Authorization: mockCredentials.user.header(
            `user:default/user-00${n}`,
          ),
        });
        const ask = async (
          n: number,
          group: string,
          status = 'provisioned',
        ) => {
          const res = await request(backend.server)
            .post(`${api}/requests`)
            .set(as(n))
            .send({
              requestType: 'grant',
              groupId: id(group),
              justification: 'Dashboards',
            });
          expect([res.status, res.body.status]).toEqual([201, status]);
        };
        const run = async (route: 'sync' | 'activity') => {
          const started = await request(backend.server)
            .post(`${api}/admin/${route}`)
            .set(as(1));
          expect(started.status).toBe(202);
          for (let i = 0; i < 200; i += 1) {
            const res = await request(backend.server)
              .get(`${api}/admin/jobs/${started.body.jobRunId}`)
              .set(as(1));
            if (res.body.outcome !== 'running') return res.body;
            await new Promise(r => setTimeout(r, 50));
          }
          throw new Error('the job did not end');
        };
        /** The export: one line per seat, by column name. */
        const rows = async () => {
          const res = await request(backend.server)
            .get(`${api}/reporting/export.csv`)
            .set(as(1));
          const [head, ...lines] = res.text.trim().split(/\r?\n/);
          return lines.map(line => {
            const values = line.split(',');
            return Object.fromEntries(
              head.split(',').map((column, i) => [column, values[i]]),
            );
          });
        };
        const stop = () => backend.stop();
        return { stop, tasks, ask, run, rows };
      }

      /** Everything stored or known to Looker gets `n` days older. */
      const days = async (n: number) => {
        for (const email of Object.keys(mockLooker)) {
          mockLooker[email] -= n * DAY;
        }
        const back = (d: Date | string) =>
          new Date(new Date(d).getTime() - n * DAY);
        for (const s of await knex(LOOKER_TABLES.memberships)) {
          const warning = s.warning_json;
          await knex(LOOKER_TABLES.memberships)
            .where({ id: s.id })
            .update({
              provisioned_at: back(s.provisioned_at),
              ...Object.fromEntries(
                [
                  'last_login_at',
                  'last_query_at',
                  'warn_30_sent_at',
                  'warn_45_sent_at',
                  'warn1_sent_at',
                  'warn2_sent_at',
                ]
                  .filter(c => s[c])
                  .map(c => [c, back(s[c])]),
              ),
              ...(warning
                ? {
                    warning_json: JSON.stringify({
                      ...warning,
                      idleSince: back(warning.idleSince).toISOString(),
                      removalNotBefore: back(warning.removalNotBefore)
                        .toISOString()
                        .slice(0, 10),
                    }),
                  }
                : {}),
            });
        }
      };
      const tiers = (viewer: object, pilot: object) => ({
        viewer,
        pilot: { licenceTier: 'viewer', ...pilot },
      });
      const usual = delays(30, 45, 60);
      const short = delays(2, 3, 5);
      const toldTo = (n: number) =>
        mails.filter(m => m.to === who(n)).map(m => m.subject);

      // Step 1: writes on, the inactivity off. People get seats.
      let plugin = await start({ enabled: false }, tiers(usual, usual));
      expect(await plugin.rows()).toEqual([]);
      for (const n of [1, 2, 3]) await plugin.ask(n, VIEWERS);
      for (const n of [4, 5]) await plugin.ask(n, PILOT);
      for (const n of [1, 2, 3, 4, 5]) mockLooker[who(n)] = Date.now();
      await plugin.run('sync');

      // Step 2: the export says what Looker's Users page says.
      const rows = await plugin.rows();
      expect(rows).toHaveLength(5);
      for (const row of rows) {
        expect(row.activity).toBe('read');
        expect(row.lastLoginAt).toBe(
          new Date(mockLooker[row.userEmail]).toISOString(),
        );
      }
      await plugin.stop();

      // Step 3: the inactivity on, in its shadow mode (the default). Access goes on being given.
      plugin = await start({ enabled: true }, tiers(usual, usual));
      let job = await plugin.run('activity');
      expect(job.summary).toMatchObject({
        inactivityShadow: true,
        seats: 5,
        notRead: 0,
        wouldWarn: 0,
      });
      await days(31);
      mockLooker[who(1)] = Date.now();
      mails.length = 0;
      await plugin.run('sync');
      job = await plugin.run('activity');
      expect(job.outcome).toBe('succeeded');
      // No cap, nobody waiting: nothing would be taken back; the idle accounts are named to be checked.
      expect(job.summary.wouldWarn).toBe(0);
      expect(job.summary.idle.map((w: any) => w.account).sort()).toEqual(
        [2, 3, 4, 5].map(who),
      );
      expect(mails).toEqual([]);
      expect((await plugin.rows()).every(r => !r.removalNotBefore)).toBe(true);
      await plugin.stop();

      // Step 4: volunteers, with short delays on a tier of their own and no policy on the others.
      for (const n of [4, 5]) mockLooker[who(n)] = Date.now();
      plugin = await start(
        { enabled: true, shadowMode: false },
        tiers({}, short),
        2,
      );
      await plugin.run('sync');
      await days(2);
      mails.length = 0;
      await plugin.run('sync');
      // Idle, the group full, and nobody waiting: nobody is warned.
      expect((await plugin.run('activity')).summary).toMatchObject({
        warned1: 0,
      });
      for (const n of [6, 7]) await plugin.ask(n, PILOT, 'queued');
      expect((await plugin.run('activity')).summary).toMatchObject({
        warned1: 2,
      });
      expect(toldTo(4)).toHaveLength(1);
      await days(1);
      await plugin.run('sync');
      expect((await plugin.run('activity')).summary).toMatchObject({
        warned2: 2,
      });
      // One volunteer signs in: the warning is cancelled. The other does not.
      mockLooker[who(4)] = Date.now();
      await plugin.run('sync');
      expect((await plugin.run('activity')).summary).toMatchObject({
        warningsCancelled: 1,
      });
      await days(2);
      await plugin.run('sync');
      job = await plugin.run('activity');
      expect(job.summary).toMatchObject({ removed: 1 });
      // The first who waited has the seat.
      expect(
        (await groups.listMembers(PILOT)).map(m => m.email).sort(),
      ).toEqual([who(4), who(6)]);
      mockLooker[who(6)] = Date.now();
      await plugin.tasks.get('looker-core-admin:notifications')!();
      expect(toldTo(5)).toContain('Looker access removed');
      // Asking again puts them in the waiting list: two wait now.
      await plugin.ask(5, PILOT, 'queued');

      // One removal a run with so few: the second one waits, and the run says so.
      mockLooker[who(4)] = Date.now() - 100 * DAY;
      mockLooker[who(6)] = Date.now() - 100 * DAY;
      await days(2);
      await plugin.run('sync');
      await plugin.run('activity');
      await days(1);
      await plugin.run('sync');
      await plugin.run('activity');
      await days(2);
      await plugin.run('sync');
      job = await plugin.run('activity');
      expect([job.outcome, job.summary.error]).toEqual([
        'failed',
        'removal_ceiling',
      ]);
      expect(job.summary).toMatchObject({ removed: 1, deferred: 1 });

      // Turned off: who was warned is told, the date goes away. The mails of the requests leave first.
      await plugin.tasks.get('looker-core-admin:notifications')!();
      await plugin.stop();
      mails.length = 0;
      plugin = await start({ enabled: false }, tiers({}, short));
      await plugin.run('sync');
      await plugin.tasks.get('looker-core-admin:notifications')!();
      expect(mails.map(m => m.subject).sort()).toEqual([
        // The removal of the run before served who waited longest.
        'A Looker seat is free for a waiting request',
        'A Looker seat of your team is no longer planned for removal',
        'Your Looker access is no longer planned for removal',
      ]);
      expect((await plugin.rows()).every(r => !r.removalNotBefore)).toBe(true);
      await plugin.stop();
    });
  },
);
