import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import {
  createDatabaseTelemetryRecorder,
  createSimulatedCloudIdentityGroupsClient,
  createUserIdentityResolver,
  gcpCoreServiceRef,
  type CloudIdentityGroupsClient,
  type GcpCoreService,
  type TelemetryRecorder,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  LOOKER_CORE_ADMIN_CONFIG_ROOT,
  LOOKER_CORE_ADMIN_PLUGIN_ID,
  lookerCoreAdminPermissions,
  readLookerCoreAdminConfig,
  type LookerCoreAdminConfig,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { Router } from 'express';
import { createLookerAuditLog } from './database/auditLog';
import { LookerStore } from './database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from './database/migrations';
import { AccessService, type DirectoryActivity } from './service/AccessService';
import { ADOPTION_JOB, createAdoption, LIST_KEPT_MS } from './service/adoption';
import { startJob } from './service/jobs';
import { createLiveLookerApiClient } from './looker/liveClient';
import {
  createLookerSimulation,
  createSimulatedLookerApiClient,
} from './looker/simulator';
import {
  createDepartureCheck,
  runLookerSync,
  SYNC_JOB,
  type SyncDeps,
} from './service/lookerSync';
import {
  ACTIVITY_JOB,
  runLookerActivity,
  createRemovalRecheck,
  withdrawStandingWarnings,
} from './service/lookerActivity';
import { createMembershipWriter } from './service/membershipWriter';
import { createNoticeWriter, sendNotices } from './service/notices';
import { callOrigin } from './service/callOrigin';
import { createRouter, type HealthStatus } from './service/router';

/** Time a run of the sync may read before it leaves the rest to the next one. */
const SYNC_BUDGET_MS = 25 * 60_000;

/**
 * Backend plugin of looker-core-admin (New Backend System). Routes live under `/api/looker-core-admin/v1`
 * (SUITE.md §5); `GET /v1/health` is public.
 *
 * @public
 */
export const lookerCoreAdminPlugin = createBackendPlugin({
  pluginId: LOOKER_CORE_ADMIN_PLUGIN_ID,
  register(env) {
    env.registerInit({
      deps: {
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        auth: coreServices.auth,
        userInfo: coreServices.userInfo,
        permissions: coreServices.permissions,
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        database: coreServices.database,
        permissionsRegistry: coreServices.permissionsRegistry,
        scheduler: coreServices.scheduler,
        catalog: catalogServiceRef,
        gcpCore: gcpCoreServiceRef,
      },
      async init(deps) {
        const { httpRouter, config, logger, permissionsRegistry } = deps;
        permissionsRegistry.addPermissions(lookerCoreAdminPermissions);
        const result = readLookerCoreAdminConfig(
          config.getOptional(LOOKER_CORE_ADMIN_CONFIG_ROOT),
          { production: process.env.NODE_ENV === 'production' },
        );
        httpRouter.addAuthPolicy({
          path: '/v1/health',
          allow: 'unauthenticated',
        });
        if (!result.configured) {
          logger.warn(
            `${LOOKER_CORE_ADMIN_CONFIG_ROOT} is not configured: the plugin starts and serves only GET /v1/health`,
          );
          const router = Router();
          router.get('/v1/health', (_req, res) => {
            res.json({ status: 'ok' });
          });
          httpRouter.use(router);
          return;
        }
        result.warnings.forEach(w => logger.warn(w));
        // Issues carry a key path and a message, never the configured value (no secret in logs).
        result.issues.forEach(i => logger.error(`${i.path}: ${i.message}`));
        if (!result.config || result.issues.length > 0) {
          throw new Error(
            `Invalid ${LOOKER_CORE_ADMIN_CONFIG_ROOT} configuration: ${result.issues
              .map(i => i.path)
              .join(', ')}`,
          );
        }
        const cfg = result.config;
        logger.info(
          `${LOOKER_CORE_ADMIN_CONFIG_ROOT}: ${
            cfg.environments.length
          } environment(s), shadow mode ${cfg.shadowMode ? 'on' : 'off'}`,
        );

        const problems = providerProblems(cfg, deps.gcpCore);
        problems.forEach(p => logger.error(p));
        if (problems.length > 0) {
          throw new Error(
            `Invalid ${LOOKER_CORE_ADMIN_CONFIG_ROOT} provider configuration (see the errors above)`,
          );
        }

        const knex = await deps.database.getClient();
        const store = new LookerStore(knex);
        let health: HealthStatus = 'ok';
        try {
          await migrateLatest(knex);
          await store.syncManagedGroups(cfg.governance.managedGroups);
        } catch (e) {
          // The plugin still starts: health says degraded and the write routes answer 503.
          health = 'degraded';
          logger.error(
            `${LOOKER_CORE_ADMIN_CONFIG_ROOT}: database migrations failed (${errorName(
              e,
            )}); health is degraded and writes are refused`,
          );
        }

        const audit = createLookerAuditLog(knex);
        // Outbound call telemetry (SUITE.md §5): kept 10 days (gcp-core's retention), purged by one instance.
        const telemetry = createDatabaseTelemetryRecorder({
          knex,
          table: LOOKER_TABLES.telemetry,
        });
        await deps.scheduler.scheduleTask({
          id: `${LOOKER_CORE_ADMIN_PLUGIN_ID}:telemetry-purge`,
          frequency: { hours: 6 },
          timeout: { minutes: 5 },
          scope: 'global',
          fn: async () => {
            await telemetry.purge();
            // The list of an adoption holds names: not kept past its day.
            await store.forgetRunLists(
              ADOPTION_JOB,
              new Date(Date.now() - LIST_KEPT_MS),
            );
            // The runs of the jobs may name people (the shadow mode of the inactivity): not kept without end.
            await store.purgeJobRuns(
              new Date(Date.now() - cfg.jobRunRetentionDays * 86_400_000),
            );
          },
        });
        const writesRefused =
          cfg.providers.cloudIdentity === 'google' &&
          deps.gcpCore.settings.shadowMode;
        const groupsClient = groupsClientFor(cfg, deps.gcpCore);
        const writer = createMembershipWriter({
          groupsClient,
          audit,
          logger,
          shadowModeFor: envId =>
            cfg.environments.find(e => e.id === envId)?.shadowMode ?? true,
          getGroup: id => store.getGroup(id),
          writesRefused,
          // A write is only ever sent to a real client: live writes on a simulated one stop the start.
          telemetry,
        });
        const lookerFor = lookerClientsFor(cfg, telemetry);
        const baseUrl = config.getOptionalString('app.baseUrl');
        // gcp-core takes HTTPS links only.
        const pageLink = baseUrl?.startsWith('https://')
          ? `${baseUrl.replace(/\/+$/, '')}/looker-core`
          : undefined;
        const service = new AccessService({
          store,
          writer,
          config: cfg,
          activityOf: activityFor(cfg, deps.gcpCore, telemetry),
          logger,
          notify: createNoticeWriter(cfg),
          departureStands: createDepartureCheck({
            store,
            config: cfg,
            activityOf: activityFor(cfg, deps.gcpCore, telemetry),
            writesRefused,
          }),
          stillUnused: createRemovalRecheck({
            store,
            config: cfg,
            lookerFor,
            logger,
            writesRefused,
            activityOf: activityFor(cfg, deps.gcpCore, telemetry),
          }),
        });
        const activityOf = activityFor(cfg, deps.gcpCore, telemetry);
        const startSync = (trigger: 'schedule' | 'manual', actor?: string) =>
          startJob({ knex, store, logger }, SYNC_JOB, trigger, actor, () =>
            runLookerSync({
              store,
              writesRefused,
              service,
              config: cfg,
              groupsClient: listedIn(
                groupsClient,
                cfg.providers.cloudIdentity === 'google' &&
                  deps.gcpCore.settings.clientsMode !== 'simulated'
                  ? telemetry
                  : undefined,
              ),
              lookerFor,
              activityOf,
              logger,
              deadline: Date.now() + SYNC_BUDGET_MS,
              beforeRetries: () =>
                withdrawStandingWarnings({
                  store,
                  config: cfg,
                  writesRefused,
                }),
            }),
          );
        if (health === 'ok') {
          await deps.scheduler.scheduleTask({
            id: `${LOOKER_CORE_ADMIN_PLUGIN_ID}:${SYNC_JOB}`,
            frequency: { cron: cfg.schedule.syncCron },
            // Not at the very start of an instance.
            initialDelay: { minutes: 5 },
            timeout: { minutes: 30 },
            scope: 'global',
            fn: async () => {
              await (
                await startSync('schedule')
              ).done;
            },
          });
        }
        const shadowed = cfg.environments.filter(e => e.shadowMode);
        if (shadowed.length) {
          logger.info(
            `Shadow mode: no e-mail is sent about the requests of ${shadowed
              .map(e => e.id)
              .join(', ')}`,
          );
        }
        if (health === 'ok') {
          await deps.scheduler.scheduleTask({
            id: `${LOOKER_CORE_ADMIN_PLUGIN_ID}:notifications`,
            frequency: { minutes: 1 },
            timeout: { minutes: 10 },
            scope: 'global',
            fn: () =>
              sendNotices({
                store,
                provider: deps.gcpCore.notifications,
                config: cfg,
                logger,
                link: pageLink,
              }),
          });
        }
        const startActivity = (
          trigger: 'schedule' | 'manual',
          actor?: string,
        ) =>
          startJob({ knex, store, logger }, ACTIVITY_JOB, trigger, actor, () =>
            runLookerActivity({
              store,
              service,
              config: cfg,
              activityOf,
              lookerFor,
              audit,
              notifications: deps.gcpCore.notifications,
              writesRefused:
                cfg.providers.cloudIdentity === 'google' &&
                deps.gcpCore.settings.shadowMode,
              link: pageLink,
              logger,
              deadline: Date.now() + SYNC_BUDGET_MS,
            }),
          );
        if (health === 'ok' && cfg.inactivity.enabled) {
          await deps.scheduler.scheduleTask({
            id: `${LOOKER_CORE_ADMIN_PLUGIN_ID}:${ACTIVITY_JOB}`,
            frequency: { cron: cfg.schedule.activityCron },
            timeout: { minutes: 30 },
            scope: 'global',
            fn: async () => {
              await (
                await startActivity('schedule')
              ).done;
            },
          });
        }
        const identity = createUserIdentityResolver({
          userInfo: deps.userInfo,
          catalog: deps.catalog,
          auth: deps.auth,
          logger,
        });
        httpRouter.use(
          await createRouter({
            httpAuth: deps.httpAuth,
            permissions: deps.permissions,
            identity: {
              emailOf: async credentials =>
                (
                  await identity.resolve(credentials)
                ).email,
            },
            logger,
            config: cfg,
            store,
            audit,
            service,
            adoption: createAdoption({
              store,
              config: cfg,
              groupsClient: listedIn(
                groupsClient,
                cfg.providers.cloudIdentity === 'google' &&
                  deps.gcpCore.settings.clientsMode !== 'simulated'
                  ? telemetry
                  : undefined,
              ),
              activitiesOf: activitiesFor(cfg, deps.gcpCore, telemetry),
              knex,
              logger,
            }),
            knex,
            health: () => health,
            writesRefused,
            sync: actor => startSync('manual', actor),
            ...(cfg.inactivity.enabled
              ? { activity: (actor: string) => startActivity('manual', actor) }
              : {}),
          }),
        );
      },
    });
  },
});

/** The group reads of the sync, each recorded in the telemetry when it leaves the process. */
function listedIn(
  client: CloudIdentityGroupsClient,
  telemetry?: TelemetryRecorder,
): Pick<CloudIdentityGroupsClient, 'listMembers'> {
  return {
    listMembers: group => {
      const list = () => client.listMembers(group);
      return telemetry
        ? telemetry.track(
            {
              target: 'cloudidentity',
              operation: 'memberships.list',
              origin: callOrigin(),
            },
            list,
          )
        : list();
    },
  };
}

/**
 * The read-only Looker client of each environment: the live one when `providers.lookerApi.mode` is `live` and the
 * environment has API credentials. The simulator is read only when Cloud Identity is simulated too: simulated users
 * beside real group members would report drift that does not exist.
 */
function lookerClientsFor(
  cfg: LookerCoreAdminConfig,
  telemetry: TelemetryRecorder,
): SyncDeps['lookerFor'] {
  const clients = new Map<string, ReturnType<SyncDeps['lookerFor']>>();
  const world =
    cfg.providers.lookerApi === 'simulated' &&
    cfg.providers.cloudIdentity === 'simulated'
      ? Object.fromEntries(
          cfg.environments.map(e => [
            e.id,
            createLookerSimulation({
              env: e.id,
              now: Date.now(),
              groups: cfg.governance.managedGroups
                .filter(g => g.env === e.id)
                .map(g => ({
                  id: g.id,
                  groupEmail: g.groupEmail,
                  licenceTier: cfg.tiers[g.roleTier]?.licenceTier ?? 'viewer',
                })),
            }),
          ]),
        )
      : undefined;
  for (const env of cfg.environments) {
    if (cfg.providers.lookerApi === 'simulated') {
      clients.set(
        env.id,
        world ? createSimulatedLookerApiClient(world, env.id) : 'simulated',
      );
    } else if (env.lookerApi) {
      clients.set(
        env.id,
        createLiveLookerApiClient({
          baseUrl: env.lookerBaseUrl,
          clientId: env.lookerApi.clientId,
          clientSecret: env.lookerApi.clientSecret,
          origin: 'JOB',
          telemetry,
        }),
      );
    }
  }
  return env => clients.get(env) ?? 'not_configured';
}

/**
 * Cloud Identity client: gcp-core's (real Google client or its simulated twin, per `gcpCore.clients.mode`) when
 * `providers.cloudIdentity.mode` is `google`; a local simulator seeded with the managed groups otherwise.
 */
function groupsClientFor(
  cfg: LookerCoreAdminConfig,
  gcpCore: GcpCoreService,
): CloudIdentityGroupsClient {
  if (cfg.providers.cloudIdentity === 'google') {
    return gcpCore.clients.cloudIdentityGroups;
  }
  return createSimulatedCloudIdentityGroupsClient(
    Object.fromEntries(
      cfg.governance.managedGroups.map(g => [g.groupEmail, []]),
    ),
  );
}

/** The same for many accounts: gcp-core's grouped read, account by account when the group cannot be read. */
export function activitiesFor(
  cfg: LookerCoreAdminConfig,
  gcpCore: GcpCoreService,
  telemetry?: TelemetryRecorder,
): (emails: string[]) => Promise<Map<string, DirectoryActivity>> {
  const one = activityFor(cfg, gcpCore, telemetry);
  const outbound = gcpCore.settings?.directoryMode !== 'catalog';
  return async (emails: string[]) => {
    const grouped = gcpCore.directory.getAccounts?.bind(gcpCore.directory);
    if (cfg.providers.directory !== 'simulated' && grouped) {
      const get = () => grouped(emails);
      try {
        const found = await (telemetry && outbound
          ? telemetry.track(
              {
                target: 'directory',
                operation: 'accounts.batchGet',
                origin: callOrigin(),
              },
              get,
            )
          : get());
        return new Map(
          emails.map(e => [e, found.get(e)?.activity ?? 'unknown']),
        );
      } catch {
        // One account that cannot be read must not leave the others unconfirmed.
      }
    }
    const known = new Map<string, DirectoryActivity>();
    let next = 0;
    const worker = async () => {
      while (next < emails.length) {
        const email = emails[next++];
        known.set(email, await one(email).catch(() => 'unknown' as const));
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    return known;
  };
}

/**
 * Directory activity of an account (`AccessService` decides what each outcome allows): gcp-core's directory
 * provider (`gcpCore.directory.mode`) unless `providers.directory.mode` is `simulated` (everyone active, refused with
 * live writes by the config reader, in every environment). An account the directory does not know, or names without a
 * status it can map, is `unknown`, never `inactive`; a lookup error propagates and the service treats it as `unknown`.
 * A lookup in gcp-core's directory provider that leaves the process is recorded in the telemetry (never the address).
 * Exported for tests.
 */
export function activityFor(
  cfg: LookerCoreAdminConfig,
  gcpCore: GcpCoreService,
  telemetry?: TelemetryRecorder,
): (email: string) => Promise<DirectoryActivity> {
  if (cfg.providers.directory === 'simulated') return async () => 'active';
  // gcp-core's catalog is read inside Backstage (a simulated directory with this provider stops the start).
  const outbound = gcpCore.settings?.directoryMode !== 'catalog';
  return async (email: string) => {
    const get = () => gcpCore.directory.getAccount(email);
    const account = await (telemetry && outbound
      ? telemetry.track(
          {
            target: 'directory',
            operation: 'accounts.get',
            origin: callOrigin(),
          },
          get,
        )
      : get());
    if (!account) return 'unknown';
    // gcp-core's tri-state, passed through: a named account whose status the directory cannot map stays `unknown`.
    return account.activity;
  };
}

/**
 * Start-time checks that need gcp-core's settings: live writes through gcp-core's Cloud Identity client must not hit
 * its simulator, and a non-simulated directory provider must not silently read gcp-core's simulated directory.
 * Each problem stops the start, naming the keys (never a value).
 */
export function providerProblems(
  cfg: LookerCoreAdminConfig,
  gcpCore: Pick<GcpCoreService, 'settings'>,
): string[] {
  const problems: string[] = [];
  const live = cfg.environments.some(e => !e.shadowMode);
  if (
    live &&
    cfg.providers.cloudIdentity === 'google' &&
    gcpCore.settings.clientsMode === 'simulated'
  ) {
    problems.push(
      `${LOOKER_CORE_ADMIN_CONFIG_ROOT}.providers.cloudIdentity.mode is google with shadowMode off, but gcpCore.clients.mode is simulated: no write would reach Cloud Identity`,
    );
  }
  if (
    cfg.providers.directory === 'catalog' &&
    gcpCore.settings.directoryMode !== 'catalog'
  ) {
    problems.push(
      `${LOOKER_CORE_ADMIN_CONFIG_ROOT}.providers.directory.mode is catalog, but gcpCore.directory.mode is ${gcpCore.settings.directoryMode}: set gcpCore.directory.mode to catalog`,
    );
  }
  if (
    cfg.providers.directory === 'gcp-core' &&
    gcpCore.settings.directoryMode === 'simulated'
  ) {
    problems.push(
      `${LOOKER_CORE_ADMIN_CONFIG_ROOT}.providers.directory.mode is gcp-core, but gcpCore.directory.mode is simulated: every real account would be unknown`,
    );
  }
  return problems;
}

function errorName(e: unknown): string {
  return e instanceof Error ? e.name : 'unknown error';
}
