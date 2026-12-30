import {
  configBoolean,
  configNumber,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { z } from 'zod';
import { LOOKER_CORE_ADMIN_CONFIG_ROOT as ROOT } from '../constants';
import { LOOKER_HISTORY_DAYS } from '../engine/freshness';
import { isSuiteEmail, LICENCE_TIERS, normalizeEmail } from '../model/types';
import type {
  InactivityPolicy,
  LicenceTier,
  ManagedGroup,
  TierPolicy,
} from '../model/types';

/**
 * Reader of the `lookerCoreAdmin` configuration (spec §6, ADR 0003, ADR 0004). Structure is checked with Zod, then
 * the cross-field rules. Every issue names its key path and never the value (a secret set in the wrong field must
 * not reach a log).
 */

/** @public */
export interface ConfigIssue {
  path: string;
  message: string;
}

/** @public */
export interface EnvironmentConfig {
  id: string;
  name: string;
  gcpProjectId?: string;
  lookerBaseUrl: string;
  /** How users sign in to the instance: only Google OAuth in v1 (#33), where Google Groups are mirrored. */
  authentication: 'google-oauth';
  /** Effective shadow mode of this environment (global OR its own). */
  shadowMode: boolean;
  lookerApi?: { clientId: string; clientSecret: string };
}

/** What the `looker-sync` job may do beyond reading (`lookerCoreAdmin.sync`). @public */
export interface SyncConfig {
  /** Remove a seat holder the directory reports as inactive (through the shadow boundary). Default true. */
  offboardDeparted: boolean;
  /** A run that would remove more than this share of all seats (at least one) removes nothing. */
  maxRemovalShare: number;
  /** Past this many days without a good read, the figures of a seat are said old and are not counted as current. */
  maxReadAgeDays: number;
  /** Days a group member may stay without ever signing in before it is reported. */
  orphanGraceDays: number;
}

/** Notices, then removal, of seats nobody uses (`lookerCoreAdmin.inactivity`, #21). @public */
export interface InactivityConfig {
  /** Default false: nobody is warned nor removed. */
  enabled: boolean;
  /**
   * Default true: the job only says who would be warned and removed, while access goes on being given for real. Its
   * own switch, apart from `shadowMode`.
   */
  shadowMode: boolean;
  /** A run that would remove more than this share of the seats (at least one) does nothing at all. */
  maxReclaimShare: number;
  /** Accounts never warned nor removed, lowercased. */
  exceptions: string[];
  /** Also warn and remove who was never seen signing in nor querying, counted from the day the seat was given. Default true. */
  reclaimNeverSignedIn: boolean;
}

/** What is told by e-mail, and about which events (`lookerCoreAdmin.notifications`). @public */
export type NotificationEvent =
  | 'requestReceived'
  | 'requestApproved'
  | 'requestRejected'
  | 'waitlistPlace'
  | 'requestWithdrawn'
  | 'accessFailed'
  | 'accessInPlace'
  | 'seatRemoved';

/** @public */
export const NOTIFICATION_EVENTS: readonly NotificationEvent[] = [
  'requestReceived',
  'requestApproved',
  'requestRejected',
  'waitlistPlace',
  'requestWithdrawn',
  'accessFailed',
  'accessInPlace',
  'seatRemoved',
];

/** @public */
export interface LookerCoreAdminConfig {
  mode: 'native';
  shadowMode: boolean;
  environments: EnvironmentConfig[];
  tiers: Record<string, TierPolicy>;
  governance: {
    defaultApprovers: string[];
    preApprovedDomains: string[];
    /** E-mail domains of the accounts that may receive a seat; empty: any (the directory check still applies). */
    allowedUserEmailDomains: string[];
    minJustificationLength: number;
    /** Days an approved grant may stay without the directory confirming its account; 0 = no limit. */
    approvedGrantMaxAge: number;
    managedGroups: ManagedGroup[];
  };
  /** A label said after the amounts; nothing is converted. */
  currency?: string;
  schedule: { syncCron: string; activityCron: string };
  sync: SyncConfig;
  inactivity: InactivityConfig;
  /** Days the runs of the jobs are kept: their summaries may name people. */
  jobRunRetentionDays: number;
  /** Which events are told; all of them by default. */
  notifications: Record<NotificationEvent, boolean>;
  /**
   * Licence tier of a Looker role by its lowercased name, for a read-only API user that cannot read permission sets
   * (#31). Raises the tier the permissions give, never lowers it.
   */
  roleTierFallback: Record<string, LicenceTier>;
  /** The `system__activity` query of the activity job: a constant overridable by configuration (#32). */
  activityQuery: ActivityQuery;
  providers: {
    cloudIdentity: 'google' | 'simulated';
    lookerApi: 'live' | 'simulated';
    directory: 'catalog' | 'gcp-core' | 'simulated';
  };
}

/** @public */
export type LookerCoreAdminConfigResult =
  | { configured: false }
  | {
      configured: true;
      config?: LookerCoreAdminConfig;
      issues: ConfigIssue[];
      warnings: string[];
    };

/** View and field names of the `system__activity` query, one per value the activity job reads. @public */
export interface ActivityQuery {
  view: string;
  fields: {
    email: string;
    lastLoginAt: string;
    lastQueryAt: string;
    queries30d: string;
    /** The date of a query, filtered on the last 30 days for `queries30d`. */
    queryDate: string;
  };
}

/**
 * Default `system__activity` query: the names the simulator answers. The Explore and field names of a real instance
 * are not documented (#32), so a live Looker API needs them in configuration (`providers.lookerApi.activityQuery`).
 *
 * @public
 */
export const DEFAULT_ACTIVITY_QUERY: ActivityQuery = Object.freeze({
  view: 'simulated',
  fields: Object.freeze({
    email: 'simulated.user_email',
    lastLoginAt: 'simulated.last_login_at',
    lastQueryAt: 'simulated.last_query_at',
    queries30d: 'simulated.query_count_30d',
    queryDate: 'simulated.query_date',
  }),
});

/** The only sign-in method whose Google Groups mirroring is documented (#33). */
const SUPPORTED_AUTHENTICATION = 'google-oauth';

/** Defaults of the technical tunables (spec §6). @public */
export const LOOKER_CORE_ADMIN_DEFAULTS = {
  syncCron: '0 */3 * * *',
  activityCron: '0 6 * * *',
  maxRemovalShare: 0.1,
  maxReadAgeDays: 2,
  maxReclaimShare: 0.1,
  orphanGraceDays: 14,
  /** Spec §4.1: the business justification is mandatory, with no minimum length given; adopters may raise it. */
  minJustificationLength: 1,
  /** Operator decision of 2026-12-07 (#39). */
  approvedGrantMaxAge: 7,
} as const;

const ID = /^[a-z0-9][a-z0-9_-]*$/;
// RFC 2606 §3 placeholder domains, refused in production (SUITE.md §5, Links).
const PLACEHOLDER_DOMAINS = ['example.com', 'example.org', 'example.net'];

// An e-mail gcp-core's Cloud Identity client accepts (`isSuiteEmail`: the suite's format, gcp-core `isValidEmail`,
// SUITE.md §5 "Identity", without a quote): an address that client would refuse stops the start instead of failing
// every write later. An IAM prefix (`user:`), which
// `isValidEmail` strips before it checks, is refused: the value is used as given.
const email = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isSuiteEmail, { error: 'must be an e-mail address' });
/**
 * Backstage substitutes `${ENV_VAR}` as a string, so a key set from the environment arrives as "true" or "12". The
 * suite's strict helpers (gcp-core `configBoolean`, `configNumber`) accept a real value, "true"/"false" or a plain
 * decimal string, and make anything else an issue (fatal at start), never a silent default: a mistyped safety switch
 * cannot fail open. Keys stay optional here because their defaults depend on other keys (`shadowMode` and its
 * deprecated alias `dryRun`, the per-licence-tier approval defaults); the defaults are applied after parsing.
 */
const flag = configBoolean(false).optional();
const nonNegInt = configNumber(0, { int: true, min: 0 });
/** A required whole number: `configNumber` would give its default to an absent key. */
const requiredNonNegInt = z
  .custom(v => v !== undefined, { error: 'Required' })
  .pipe(nonNegInt);
const mockAlias = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .enum([...values, 'mock'] as [T | 'mock', ...(T | 'mock')[]])
    .transform(v => (v === 'mock' ? 'simulated' : v) as T);

const schema = z.strictObject({
  mode: z.enum(['native', 'proxy']).optional(),
  shadowMode: flag.optional(),
  dryRun: flag.optional(),
  environments: z
    .array(
      z.strictObject({
        id: z
          .string()
          .regex(ID, { error: 'must be lowercase letters, digits, - or _' }),
        name: z.string().optional(),
        gcpProjectId: z.string().optional(),
        lookerBaseUrl: z.string(),
        authentication: z.string().optional(),
        shadowMode: flag.optional(),
        lookerApi: z
          .strictObject({ clientId: z.string(), clientSecret: z.string() })
          .optional(),
      }),
    )
    .optional(),
  tiers: z
    .record(
      z.string().regex(ID, {
        error: 'tier ids must be lowercase letters, digits, - or _',
      }),
      z.strictObject({
        displayName: z.string().optional(),
        licenceTier: z
          .enum(LICENCE_TIERS as [LicenceTier, ...LicenceTier[]])
          .optional(),
        monthlyUnitCost: configNumber(0, { min: 0 }).optional(),
        globalSeatCap: nonNegInt.optional(),
        requireApproval: flag.optional(),
        managerCanApprove: flag.optional(),
        inactivityPolicy: z
          .strictObject({
            graceDays: nonNegInt.optional(),
            warn1Days: requiredNonNegInt,
            warn2Days: requiredNonNegInt,
            reclaimDays: requiredNonNegInt,
          })
          .optional(),
      }),
    )
    .optional(),
  governance: z
    .strictObject({
      defaultApprovers: z.array(email).optional(),
      preApprovedDomains: z.array(z.string()).optional(),
      allowedUserEmailDomains: z
        .array(
          z
            .string()
            .trim()
            .toLowerCase()
            .regex(
              /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
              {
                error: 'must be a bare e-mail domain such as example.com',
              },
            ),
        )
        .optional(),
      minJustificationLength: configNumber(1, {
        int: true,
        min: 1,
        max: 2000,
      }).optional(),
      approvedGrantMaxAge: nonNegInt.optional(),
      managedGroups: z
        .array(
          z.strictObject({
            env: z.string(),
            domain: z.string(),
            costCenter: z.string().optional(),
            catalogEntityRef: z.string().optional(),
            roleTier: z.string(),
            groupEmail: email,
            managerEmail: email.optional(),
            preApproved: flag.optional(),
            seatCap: nonNegInt.optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  roleTierFallback: z
    .record(
      z.string().min(1),
      z.enum(LICENCE_TIERS as [LicenceTier, ...LicenceTier[]]),
    )
    .optional(),
  schedule: z
    .strictObject({
      syncCron: z.string().optional(),
      activityCron: z.string().optional(),
    })
    .optional(),
  jobRunRetentionDays: configNumber(90, { min: 1 }).optional(),
  inactivity: z
    .strictObject({
      enabled: flag.optional(),
      shadowMode: flag.optional(),
      maxReclaimShare: configNumber(0.1, { min: 0, max: 1 }).optional(),
      exceptions: z.array(z.string()).optional(),
      reclaimNeverSignedIn: flag.optional(),
    })
    .optional(),
  sync: z
    .strictObject({
      offboardDeparted: flag.optional(),
      maxRemovalShare: configNumber(0.1, { min: 0, max: 1 }).optional(),
      orphanGraceDays: nonNegInt.optional(),
      maxReadAgeDays: configNumber(2, { min: 1 }).optional(),
    })
    .optional(),
  notifications: z
    .strictObject({
      events: z
        .strictObject({
          requestReceived: flag.optional(),
          requestApproved: flag.optional(),
          requestRejected: flag.optional(),
          waitlistPlace: flag.optional(),
          requestWithdrawn: flag.optional(),
          accessFailed: flag.optional(),
          accessInPlace: flag.optional(),
          seatRemoved: flag.optional(),
        })
        .optional(),
    })
    .optional(),
  currency: z.string().trim().min(1).max(12).optional(),
  providers: z
    .strictObject({
      cloudIdentity: z
        .strictObject({
          mode: mockAlias(['google', 'simulated'] as const).optional(),
        })
        .optional(),
      lookerApi: z
        .strictObject({
          mode: mockAlias(['live', 'simulated'] as const).optional(),
          activityQuery: z
            .strictObject({
              view: z.string().min(1).optional(),
              fields: z
                .strictObject({
                  email: z.string().min(1).optional(),
                  lastLoginAt: z.string().min(1).optional(),
                  lastQueryAt: z.string().min(1).optional(),
                  queries30d: z.string().min(1).optional(),
                  queryDate: z.string().min(1).optional(),
                })
                .optional(),
            })
            .optional(),
        })
        .optional(),
      directory: z
        .strictObject({
          mode: mockAlias([
            'catalog',
            'gcp-core',
            'simulated',
          ] as const).optional(),
        })
        .optional(),
    })
    .optional(),
});

function keyPath(segments: ReadonlyArray<PropertyKey>): string {
  let out = ROOT;
  for (const s of segments) {
    out += typeof s === 'number' ? `[${s}]` : `.${String(s)}`;
  }
  return out;
}

/** Zod messages name types and options, never the input; the custom ones above are fixed strings. */
function zodIssues(error: z.ZodError): ConfigIssue[] {
  return error.issues.map(issue => {
    if (issue.code === 'unrecognized_keys') {
      return {
        path: keyPath(issue.path),
        message: `unknown key(s): ${issue.keys.join(', ')}`,
      };
    }
    if (issue.code === 'invalid_type') {
      return {
        path: keyPath(issue.path),
        message: `must be ${issue.expected}`,
      };
    }
    return { path: keyPath(issue.path), message: issue.message };
  });
}

function checkUrl(value: string, production: boolean): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute HTTPS URL';
  }
  if (url.protocol !== 'https:') return 'must be an absolute HTTPS URL';
  // The API lives at <origin>/api/4.0: anything else in the URL is a mistake, and credentials would leak into logs.
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    return 'must be the instance origin only (https://host[:port]), without credentials, path, query or fragment';
  }
  const host = url.hostname.toLowerCase();
  if (
    production &&
    PLACEHOLDER_DOMAINS.some(d => host === d || host.endsWith(`.${d}`))
  ) {
    return 'is a placeholder domain, refused in production';
  }
  return undefined;
}

/**
 * Reads and validates the `lookerCoreAdmin` section. `production` refuses placeholder domains (pass
 * `process.env.NODE_ENV === 'production'` from the backend).
 *
 * @public
 */
export function readLookerCoreAdminConfig(
  raw: unknown,
  options: { production: boolean },
): LookerCoreAdminConfigResult {
  if (raw === undefined || raw === null) return { configured: false };
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    return { configured: true, issues: zodIssues(parsed.error), warnings: [] };
  const c = parsed.data;
  const issues: ConfigIssue[] = [];
  const warnings: string[] = [];
  const issue = (path: string, message: string) =>
    issues.push({ path: `${ROOT}.${path}`, message });

  if (c.mode === 'proxy')
    issue('mode', 'proxy mode is not implemented yet (ADR 0005); use native');
  if (
    c.shadowMode !== undefined &&
    c.dryRun !== undefined &&
    c.shadowMode !== c.dryRun
  ) {
    issue(
      'dryRun',
      'conflicts with shadowMode; remove dryRun (deprecated alias of shadowMode)',
    );
  }
  if (c.dryRun !== undefined) {
    warnings.push(`${ROOT}.dryRun is deprecated: use ${ROOT}.shadowMode`);
  }
  const shadowMode = c.shadowMode ?? c.dryRun ?? true;

  const environments: EnvironmentConfig[] = [];
  const envIds = new Set<string>();
  const liveLooker = c.providers?.lookerApi?.mode === 'live';
  if (!c.environments?.length) {
    issue('environments', 'at least one environment is required');
  }
  (c.environments ?? []).forEach((env, i) => {
    if (envIds.has(env.id))
      issue(`environments[${i}].id`, 'duplicate environment id');
    envIds.add(env.id);
    const urlProblem = checkUrl(env.lookerBaseUrl, options.production);
    if (urlProblem) issue(`environments[${i}].lookerBaseUrl`, urlProblem);
    if (env.authentication !== SUPPORTED_AUTHENTICATION) {
      issue(
        `environments[${i}].authentication`,
        env.authentication === undefined
          ? `is required: set ${SUPPORTED_AUTHENTICATION} (the only sign-in method supported in v1)`
          : `only ${SUPPORTED_AUTHENTICATION} is supported in v1: Google Groups mirroring is documented for Google OAuth only; Workforce Identity Federation and SAML/OIDC instances are not supported`,
      );
    }
    if (liveLooker && !env.lookerApi) {
      issue(
        `environments[${i}].lookerApi`,
        'is required when providers.lookerApi.mode is live',
      );
    }
    if (shadowMode && env.shadowMode === false) {
      warnings.push(
        `${ROOT}.environments[${i}].shadowMode is ignored: the global shadowMode is on`,
      );
    }
    environments.push({
      id: env.id,
      name: env.name ?? env.id,
      gcpProjectId: env.gcpProjectId,
      lookerBaseUrl: env.lookerBaseUrl.replace(/\/+$/, ''),
      authentication: SUPPORTED_AUTHENTICATION,
      shadowMode: shadowMode || env.shadowMode === true,
      lookerApi: env.lookerApi,
    });
  });

  const tiers: Record<string, TierPolicy> = {};
  for (const [id, t] of Object.entries(c.tiers ?? {})) {
    const official = (LICENCE_TIERS as readonly string[]).includes(id);
    const licenceTier =
      t.licenceTier ?? (official ? (id as LicenceTier) : undefined);
    if (!licenceTier) {
      issue(
        `tiers.${id}.licenceTier`,
        'required for a tier id other than developer, standard or viewer',
      );
      continue;
    }
    let inactivityPolicy: InactivityPolicy | undefined;
    if (t.inactivityPolicy) {
      const p = { graceDays: 0, ...t.inactivityPolicy };
      if (!(p.warn1Days < p.warn2Days && p.warn2Days < p.reclaimDays)) {
        issue(
          `tiers.${id}.inactivityPolicy`,
          'needs warn1Days < warn2Days < reclaimDays',
        );
      }
      // Looker keeps 90 days of queries: past that, somebody who queries without signing in again would look idle.
      if (c.inactivity?.enabled && p.reclaimDays > LOOKER_HISTORY_DAYS) {
        issue(
          `tiers.${id}.inactivityPolicy.reclaimDays`,
          `at most ${LOOKER_HISTORY_DAYS} while inactivity is enabled: Looker keeps no older query`,
        );
      }
      inactivityPolicy = p;
    }
    tiers[id] = {
      id,
      displayName: t.displayName ?? id,
      licenceTier,
      monthlyUnitCost: t.monthlyUnitCost,
      globalSeatCap: t.globalSeatCap,
      // Developer seats cost the most (spec §3.2): approval by the default approvers unless the adopter says otherwise.
      requireApproval: t.requireApproval ?? licenceTier === 'developer',
      managerCanApprove: t.managerCanApprove ?? licenceTier !== 'developer',
      inactivityPolicy,
    };
  }

  const managedGroups: ManagedGroup[] = [];
  const groupIds = new Set<string>();
  (c.governance?.managedGroups ?? []).forEach((g, i) => {
    if (!envIds.has(g.env))
      issue(
        `governance.managedGroups[${i}].env`,
        'is not a configured environment id',
      );
    if (!Object.prototype.hasOwnProperty.call(c.tiers ?? {}, g.roleTier)) {
      issue(
        `governance.managedGroups[${i}].roleTier`,
        'is not a configured tier id',
      );
    }
    const id = `${g.env}:${g.groupEmail}`;
    if (groupIds.has(id))
      issue(
        `governance.managedGroups[${i}].groupEmail`,
        'duplicate managed group in this environment',
      );
    groupIds.add(id);
    const group: ManagedGroup = {
      id,
      env: g.env,
      domain: g.domain,
      roleTier: g.roleTier,
      groupEmail: g.groupEmail,
      preApproved: g.preApproved ?? false,
      active: true,
    };
    if (g.costCenter !== undefined) group.costCenter = g.costCenter;
    if (g.catalogEntityRef !== undefined)
      group.catalogEntityRef = g.catalogEntityRef;
    if (g.managerEmail !== undefined) group.managerEmail = g.managerEmail;
    if (g.seatCap !== undefined) group.seatCap = g.seatCap;
    managedGroups.push(group);
  });

  // Live writes need real providers: a simulated client would answer "done" while nothing changes in Cloud Identity
  // (a revoked user would keep access), and a simulated directory reports every account active.
  const cloudIdentity = c.providers?.cloudIdentity?.mode ?? 'simulated';
  const directory = c.providers?.directory?.mode ?? 'simulated';
  if (environments.some(e => !e.shadowMode)) {
    if (cloudIdentity === 'simulated') {
      issue(
        'providers.cloudIdentity.mode',
        'must be google when an environment has shadowMode off (live writes)',
      );
    }
    if (directory === 'simulated') {
      issue(
        'providers.directory.mode',
        'must be catalog or gcp-core when an environment has shadowMode off (live writes)',
      );
    }
  }

  const overrides = c.providers?.lookerApi?.activityQuery;
  const activityQuery: ActivityQuery = {
    view: overrides?.view ?? DEFAULT_ACTIVITY_QUERY.view,
    fields: {
      ...DEFAULT_ACTIVITY_QUERY.fields,
      // The History explore's "Created Date", which Google documents: a live instance need not set it.
      ...(liveLooker ? { queryDate: 'history.created_date' } : {}),
      ...overrides?.fields,
    },
  };
  if (
    liveLooker &&
    (activityQuery.view === DEFAULT_ACTIVITY_QUERY.view ||
      (
        Object.keys(DEFAULT_ACTIVITY_QUERY.fields) as Array<
          keyof ActivityQuery['fields']
        >
      ).some(k => activityQuery.fields[k] === DEFAULT_ACTIVITY_QUERY.fields[k]))
  ) {
    issue(
      'providers.lookerApi.activityQuery',
      'is required when providers.lookerApi.mode is live: the default names are those of the simulator; set the view and the four fields of your instance',
    );
  }

  const roleTierFallback: Record<string, LicenceTier> = {};
  for (const [name, tier] of Object.entries(c.roleTierFallback ?? {})) {
    roleTierFallback[name.trim().toLowerCase()] = tier;
  }

  (c.inactivity?.exceptions ?? []).forEach((account, i) => {
    // A mistyped exception would protect nobody, silently.
    if (!isSuiteEmail(normalizeEmail(account))) {
      issue(`inactivity.exceptions[${i}]`, 'not an e-mail address');
    }
  });

  if (issues.length > 0) return { configured: true, issues, warnings };
  return {
    configured: true,
    issues,
    warnings,
    config: {
      mode: 'native',
      shadowMode,
      environments,
      tiers,
      governance: {
        defaultApprovers: (c.governance?.defaultApprovers ?? []).map(
          normalizeEmail,
        ),
        preApprovedDomains: c.governance?.preApprovedDomains ?? [],
        allowedUserEmailDomains: c.governance?.allowedUserEmailDomains ?? [],
        minJustificationLength:
          c.governance?.minJustificationLength ??
          LOOKER_CORE_ADMIN_DEFAULTS.minJustificationLength,
        approvedGrantMaxAge:
          c.governance?.approvedGrantMaxAge ??
          LOOKER_CORE_ADMIN_DEFAULTS.approvedGrantMaxAge,
        managedGroups,
      },
      schedule: {
        syncCron: c.schedule?.syncCron ?? LOOKER_CORE_ADMIN_DEFAULTS.syncCron,
        activityCron:
          c.schedule?.activityCron ?? LOOKER_CORE_ADMIN_DEFAULTS.activityCron,
      },
      sync: {
        offboardDeparted: c.sync?.offboardDeparted ?? true,
        maxRemovalShare:
          c.sync?.maxRemovalShare ?? LOOKER_CORE_ADMIN_DEFAULTS.maxRemovalShare,
        orphanGraceDays:
          c.sync?.orphanGraceDays ?? LOOKER_CORE_ADMIN_DEFAULTS.orphanGraceDays,
        maxReadAgeDays:
          c.sync?.maxReadAgeDays ?? LOOKER_CORE_ADMIN_DEFAULTS.maxReadAgeDays,
      },
      inactivity: {
        enabled: c.inactivity?.enabled ?? false,
        maxReclaimShare:
          c.inactivity?.maxReclaimShare ??
          LOOKER_CORE_ADMIN_DEFAULTS.maxReclaimShare,
        exceptions: (c.inactivity?.exceptions ?? []).map(normalizeEmail),
        shadowMode: c.inactivity?.shadowMode ?? true,
        reclaimNeverSignedIn: c.inactivity?.reclaimNeverSignedIn ?? true,
      },
      jobRunRetentionDays: c.jobRunRetentionDays ?? 90,
      notifications: Object.fromEntries(
        NOTIFICATION_EVENTS.map(event => [
          event,
          c.notifications?.events?.[event] ?? true,
        ]),
      ) as Record<NotificationEvent, boolean>,
      currency: c.currency,
      roleTierFallback,
      activityQuery,
      providers: {
        cloudIdentity,
        lookerApi: c.providers?.lookerApi?.mode ?? 'simulated',
        directory,
      },
    },
  };
}
