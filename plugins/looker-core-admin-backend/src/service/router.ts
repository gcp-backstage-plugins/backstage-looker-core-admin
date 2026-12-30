import type {
  BackstageCredentials,
  BackstageUserPrincipal,
  HttpAuthService,
  LoggerService,
  PermissionsService,
} from '@backstage/backend-plugin-api';
import {
  AuthorizeResult,
  type BasicPermission,
} from '@backstage/plugin-permission-common';
import {
  isGcpCoreError,
  toErrorBody,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { toCsvStream } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  approveRequestBodySchema,
  auditQuerySchema,
  cancelRequestBodySchema,
  createRequestBodySchemaWith,
  driftQuerySchema,
  errorBody,
  exportQuerySchema,
  listGroupsQuerySchema,
  listRequestsQuerySchema,
  lookerAdminManagePermission,
  adoptionConfirmBodySchema,
  adoptionScopeSchema,
  lookerAdminReadPermission,
  lookerReportingReadPermission,
  lookerRequestApprovePermission,
  lookerRequestCreatePermission,
  lookerRequestReadPermission,
  lookerUserReplacePermission,
  normalizeEmail,
  previewRequestBodySchema,
  rejectRequestBodySchema,
  replacementBodySchema,
  activityLabel,
  activityState,
  queriesOlderThanHistory,
  summariseSeats,
  teamSeatsBodySchema,
  summariseUnseated,
  unitCostOf,
  zodErrorDetails,
  type LookerCoreAdminConfig,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type { Knex } from 'knex';
import { z } from 'zod';
import type { LookerAuditLog } from '../database/auditLog';
import {
  ConflictError,
  type LookerStore,
  type StoredMembership,
  type StoredRequest,
} from '../database/LookerStore';
import { AdoptionRefused, type Adoption } from './adoption';
import { capsBelowHeld } from './demand';
import { AccessError, type AccessService } from './AccessService';
import { startJob } from './jobs';
import { retryAndPromote, SYNC_JOB } from './lookerSync';

/** Liveness of the plugin: `degraded` when its database could not be migrated (writes are refused). @public */
export type HealthStatus = 'ok' | 'degraded';

/** @public */
export interface RouterOptions {
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  /** Lowercased e-mail of a signed-in user (gcp-core `createUserIdentityResolver` in the plugin). */
  identity: {
    emailOf(
      credentials: BackstageCredentials<BackstageUserPrincipal>,
    ): Promise<string>;
  };
  logger: LoggerService;
  config: LookerCoreAdminConfig;
  store: LookerStore;
  audit: LookerAuditLog;
  service: AccessService;
  adoption: Adoption;
  knex: Knex;
  health: () => HealthStatus;
  /** gcp-core refuses every write to Cloud Identity (`gcpCore.shadowMode`). */
  writesRefused?: boolean;
  /** Starts the sync job; absent (tests): only what waits is retried. */
  sync?: (actor: string) => Promise<{ jobRunId: string }>;
  /** Starts the inactivity job; absent when it is off. */
  activity?: (actor: string) => Promise<{ jobRunId: string }>;
}

/** A refusal with a suite error code (SUITE.md §5 envelope). */
class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** A run without the names an adoption lists: those are read on its own route. */
function withoutLists<T extends { summary?: Record<string, unknown> }>(
  run: T,
): T {
  if (!run.summary) return run;
  const { preview: _list, unmatched: _names, ...summary } = run.summary;
  return { ...run, summary };
}

/** A system reason is a code; a reason typed by a person is free text. */
const SYSTEM_REASON = /^[A-Z]+(_[A-Z]+)*$/;
/** The system reasons that say nothing about an account: every other one, known or not, is masked. */
const OPEN_REASONS = new Set(['GROUP_INACTIVE']);
const tellsNothing = (reason = '') =>
  !SYSTEM_REASON.test(reason) || OPEN_REASONS.has(reason);
const idSchema = z.uuid();

/** Column order of the CSV export, also used when there is no seat (header line only). */
const emptyCsvRow = {
  env: '',
  domain: '',
  costCenter: '',
  groupEmail: '',
  tier: '',
  userEmail: '',
  status: '',
  provisionedAt: '',
  lastLoginAt: '',
  idleDays: '',
  monthlyUnitCost: '',
  activityReadAt: '',
  activity: '',
  lastQueryAt: '',
};

type Handler = (req: Request, res: Response) => Promise<void>;
const route =
  (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

/**
 * REST `/api/looker-core-admin/v1` (spec §5.2, SUITE.md §5): every route but `/v1/health` needs a signed-in user
 * (401 otherwise) and, where the spec names one, its permission (403); bodies and queries are validated by the Zod
 * contracts of `-common` (400 with key paths, never the submitted values); every failure is the suite envelope.
 *
 * @public
 */
export async function createRouter(o: RouterOptions): Promise<express.Router> {
  const router = express.Router();
  const start =
    o.sync ??
    ((actor: string) =>
      startJob(o, SYNC_JOB, 'manual', actor, async () => ({
        summary: await retryAndPromote(o.service, o.config),
      })));
  router.use(express.json({ limit: '64kb' }));
  const createBody = createRequestBodySchemaWith(
    o.config.governance.minJustificationLength,
  );

  const user = async (req: Request) => {
    const credentials = await o.httpAuth.credentials(req, { allow: ['user'] });
    return {
      credentials,
      email: normalizeEmail(await o.identity.emailOf(credentials)),
    };
  };
  const allowed = async (
    credentials: BackstageCredentials,
    permission: BasicPermission,
  ) => {
    const [decision] = await o.permissions.authorize([{ permission }], {
      credentials,
    });
    return decision.result === AuthorizeResult.ALLOW;
  };
  /** The signed-in user, after the permission check. */
  const guard = async (req: Request, permission?: BasicPermission) => {
    const u = await user(req);
    if (permission && !(await allowed(u.credentials, permission))) {
      throw new HttpError(
        403,
        'FORBIDDEN',
        `Missing permission ${permission.name}`,
      );
    }
    return u;
  };
  const writable = () => {
    if (o.health() !== 'ok') {
      throw new HttpError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'The plugin database is unavailable: writes are refused',
      );
    }
  };
  const isAdmin = (credentials: BackstageCredentials) =>
    allowed(credentials, lookerAdminManagePermission);
  /**
   * The requests as `viewer` may read them: a system reason about the account is given to the account itself, the
   * group manager, an approver and an administrator; anybody else reads `CLOSED_BY_SYSTEM`.
   */
  const present = async (
    requests: StoredRequest[],
    viewer: { credentials: BackstageCredentials; email: string },
  ) => {
    const full =
      o.config.governance.defaultApprovers.includes(viewer.email) ||
      (await isAdmin(viewer.credentials)) ||
      (await allowed(viewer.credentials, lookerAdminReadPermission));
    const managers = new Map(
      (await o.store.listGroups({})).map(g => [g.id, g.managerEmail]),
    );
    return requests.map(r =>
      toDto(
        full ||
          r.targetEmail === viewer.email ||
          managers.get(r.groupId) === viewer.email ||
          // Only a closed request carries a system reason: a comment on any other was typed by a person.
          (r.status !== 'rejected' && r.status !== 'failed') ||
          tellsNothing(r.decisionReason)
          ? r
          : { ...r, decisionReason: 'CLOSED_BY_SYSTEM' },
      ),
    );
  };
  const requestId = (req: Request) => {
    const parsed = idSchema.safeParse(req.params.id);
    if (!parsed.success)
      throw new HttpError(404, 'NOT_FOUND', 'Unknown request');
    return parsed.data;
  };

  /** A seat with the age of its figures: past the limit, or never read, they are not given as current. */
  const dated = (s: StoredMembership) => {
    const activity = activityState(
      s.activityReadAt,
      Date.now(),
      o.config.sync.maxReadAgeDays,
    );
    const { idleDays, queries30d, warning, warn1SentAt, warn2SentAt, ...seat } =
      s;
    return {
      ...seat,
      // A date remembered from a warning that was taken back is not one the person holds.
      ...(warning && (warn1SentAt || warn2SentAt)
        ? {
            warnedAt: warn2SentAt ?? warn1SentAt,
            removalNotBefore: warning.removalNotBefore,
          }
        : {}),
      ...(activity === 'read' ? { idleDays, queries30d } : {}),
      activity,
      activityLabel: activityLabel(activity, s.activityReadAt),
      ...(queriesOlderThanHistory(s)
        ? { lastQueryOlderThanHistory: true }
        : {}),
    };
  };

  router.get('/v1/health', (_req, res) => {
    const status = o.health();
    res.status(status === 'ok' ? 200 : 503).json({ status });
  });

  router.get(
    '/v1/context',
    route(async (req, res) => {
      const { credentials, email } = await guard(req);
      const permissions = {
        request: await allowed(credentials, lookerRequestCreatePermission),
        readRequests: await allowed(credentials, lookerRequestReadPermission),
        approve: await allowed(credentials, lookerRequestApprovePermission),
        replace: await allowed(credentials, lookerUserReplacePermission),
        report: await allowed(credentials, lookerReportingReadPermission),
        readAdmin: await allowed(credentials, lookerAdminReadPermission),
        manage: await isAdmin(credentials),
      };
      const groups = await o.store.listGroups({ activeOnly: true });
      res.json({
        // Either switch leaves Cloud Identity as it is: the screens must say so.
        shadowMode: o.config.shadowMode || !!o.writesRefused,
        currency: o.config.currency,
        minJustificationLength: o.config.governance.minJustificationLength,
        environments: o.config.environments.map(e => ({
          id: e.id,
          name: e.name,
          url: e.lookerBaseUrl,
          shadowMode: e.shadowMode || !!o.writesRefused,
        })),
        tiers: Object.values(o.config.tiers).map(t => ({
          id: t.id,
          displayName: t.displayName,
          licenceTier: t.licenceTier,
          requiresApproval: t.requireApproval,
          managerApproves: t.managerCanApprove,
        })),
        permissions,
        decides:
          o.config.governance.defaultApprovers.includes(email) ||
          groups.some(g => g.managerEmail === email),
      });
    }),
  );

  router.get(
    '/v1/approvals',
    route(async (req, res) => {
      const { credentials, email } = await guard(
        req,
        lookerRequestApprovePermission,
      );
      const items = await o.service.approvals(email, {
        isAdmin: await isAdmin(credentials),
      });
      const requests = await present(
        items.map(i => i.request),
        { credentials, email },
      );
      res.json({
        items: items.map((i, n) => ({ ...i, request: requests[n] })),
      });
    }),
  );

  // A read by `POST`: a team may be named by its group addresses, which are never put in a URL.
  router.post(
    '/v1/team-seats',
    route(async (req, res) => {
      const { credentials, email } = await guard(req);
      const body = teamSeatsBodySchema.parse(req.body);
      const [report, adminRead, manage, mayReplace] = [
        await allowed(credentials, lookerReportingReadPermission),
        await allowed(credentials, lookerAdminReadPermission),
        await isAdmin(credentials),
        await allowed(credentials, lookerUserReplacePermission),
      ];
      const selected = (await o.store.listGroups({ activeOnly: true })).filter(
        g =>
          g.domain === body.domain ||
          (!!body.entityRef && g.catalogEntityRef === body.entityRef) ||
          body.groupEmails?.includes(g.groupEmail),
      );
      const seats = await o.store.listSeats({});
      const groups = selected.flatMap(g => {
        const manager = g.managerEmail === email;
        const members = manager || adminRead || manage;
        if (!members && !report) return [];
        const held = seats.filter(s => s.groupId === g.id).map(dated);
        // The same figures as the report: money in cents, nothing counted from an activity that was not read.
        const { totals } = summariseSeats(
          held.map(s => ({ ...s, idleDays: s.idleDays ?? null })),
          [g],
          o.config.tiers,
        );
        return [
          {
            id: g.id,
            env: g.env,
            domain: g.domain,
            roleTier: g.roleTier,
            groupEmail: g.groupEmail,
            seats: totals.seats,
            // A cap of 0 is no cap.
            seatCap: g.seatCap || undefined,
            idleOver30: totals.idleOver30,
            activityNotRead: totals.activityNotRead + totals.activityOld,
            // No seat costs nothing, when the tier has a price.
            monthlyCost:
              totals.seats === 0 &&
              unitCostOf(g.roleTier, o.config.tiers) !== null
                ? 0
                : totals.monthlyCost,
            canReplace: mayReplace && (manager || manage),
            members: members
              ? held.map(s => ({
                  userEmail: s.userEmail,
                  provisionedAt: s.provisionedAt,
                  lastLoginAt: s.lastLoginAt,
                  lastQueryAt: s.lastQueryAt,
                  idleDays: s.idleDays,
                  activity: s.activity,
                  activityLabel: s.activityLabel,
                  lastQueryOlderThanHistory: s.lastQueryOlderThanHistory,
                }))
              : undefined,
          },
        ];
      });
      res.json({ groups, hidden: selected.length - groups.length });
    }),
  );

  router.get(
    '/v1/me',
    route(async (req, res) => {
      const viewer = await guard(req);
      const { email } = viewer;
      const [seats, requests] = await Promise.all([
        o.store.listSeats({ userEmail: email }),
        o.store.listRequests({ involving: email }),
      ]);
      let presented: Array<object & { status: string; groupId: string }> =
        await present(requests, viewer);
      if (presented.some(r => r.status === 'queued')) {
        const over = await capsBelowHeld(o);
        const groups = await o.store.listGroups({});
        const behind = (groupId: string) => {
          const tier = groups.find(g => g.id === groupId)?.roleTier;
          return over.some(
            c => c.id === (c.scope === 'group' ? groupId : tier),
          );
        };
        presented = presented.map(r =>
          r.status === 'queued' && behind(r.groupId)
            ? { ...r, capBelowHeld: true }
            : r,
        );
      }
      res.json({ email, seats: seats.map(dated), requests: presented });
    }),
  );

  router.get(
    '/v1/groups',
    route(async (req, res) => {
      await guard(req);
      const q = listGroupsQuerySchema.parse(req.query);
      res.json({ items: await o.store.listGroups({ ...q, activeOnly: true }) });
    }),
  );

  router.get(
    '/v1/requests',
    route(async (req, res) => {
      const { credentials, email } = await guard(
        req,
        lookerRequestReadPermission,
      );
      const q = listRequestsQuerySchema.parse(req.query);
      const filter = {
        statuses: q.status ? [q.status] : undefined,
        env: q.env,
      };
      let items: StoredRequest[];
      if (q.scope === 'all') {
        if (!(await allowed(credentials, lookerAdminReadPermission))) {
          throw new HttpError(
            403,
            'FORBIDDEN',
            `Missing permission ${lookerAdminReadPermission.name}`,
          );
        }
        items = await o.store.listRequests(filter);
      } else if (q.scope === 'managed') {
        // A default approver decides on every group; a manager on the groups they manage.
        const approver = o.config.governance.defaultApprovers.includes(email);
        const groups = await o.store.listGroups({});
        const groupIds = groups
          .filter(g => approver || g.managerEmail === email)
          .map(g => g.id);
        items = groupIds.length
          ? await o.store.listRequests({ ...filter, groupIds })
          : [];
      } else {
        items = await o.store.listRequests({ ...filter, involving: email });
      }
      res.json({ items: await present(items, { credentials, email }) });
    }),
  );

  router.post(
    '/v1/requests',
    route(async (req, res) => {
      const { credentials, email } = await guard(
        req,
        lookerRequestCreatePermission,
      );
      writable();
      const body = createBody.parse(req.body);
      const created = await o.service.createRequest(email, body, {
        isAdmin: await isAdmin(credentials),
      });
      const [dto] = await present([created], { credentials, email });
      res.status(201).json(dto);
    }),
  );

  router.post(
    '/v1/requests/preview',
    route(async (req, res) => {
      const { email } = await guard(req, lookerRequestCreatePermission);
      const body = previewRequestBodySchema.parse(req.body);
      res.json(await o.service.preview(email, body.groupId));
    }),
  );

  router.post(
    '/v1/requests/:id/withdraw',
    route(async (req, res) => {
      const { credentials, email } = await guard(
        req,
        lookerRequestCreatePermission,
      );
      writable();
      const r = await o.service.withdraw(requestId(req), email);
      const [dto] = await present([r], { credentials, email });
      res.json(dto);
    }),
  );

  router.post(
    '/v1/requests/:id/approve',
    route(async (req, res) => {
      const { credentials, email } = await guard(
        req,
        lookerRequestApprovePermission,
      );
      writable();
      const id = requestId(req);
      const body = approveRequestBodySchema.parse(req.body ?? {});
      const r = await o.service.approve(id, email, body, {
        isAdmin: await isAdmin(credentials),
      });
      const [dto] = await present([r], { credentials, email });
      res.json(dto);
    }),
  );

  router.post(
    '/v1/requests/:id/reject',
    route(async (req, res) => {
      const { credentials, email } = await guard(
        req,
        lookerRequestApprovePermission,
      );
      writable();
      const id = requestId(req);
      const body = rejectRequestBodySchema.parse(req.body ?? {});
      const r = await o.service.reject(id, email, body.reason, {
        isAdmin: await isAdmin(credentials),
      });
      const [dto] = await present([r], { credentials, email });
      res.json(dto);
    }),
  );

  router.post(
    '/v1/requests/:id/cancel',
    route(async (req, res) => {
      const { credentials, email } = await guard(
        req,
        lookerAdminManagePermission,
      );
      writable();
      const id = requestId(req);
      const body = cancelRequestBodySchema.parse(req.body ?? {});
      const r = await o.service.cancel(id, email, body.reason, {
        isAdmin: true, // the permission just checked
      });
      const [dto] = await present([r], { credentials, email });
      res.json(dto);
    }),
  );

  router.post(
    '/v1/replacements',
    route(async (req, res) => {
      const { credentials, email } = await guard(
        req,
        lookerUserReplacePermission,
      );
      writable();
      const body = replacementBodySchema.parse(req.body);
      const r = await o.service.replace(email, body, {
        isAdmin: await isAdmin(credentials),
      });
      const [dto] = await present([r], { credentials, email });
      res.status(201).json(dto);
    }),
  );

  const seatsWithGroups = async () => {
    const [seats, groups] = await Promise.all([
      o.store.listSeats({}),
      o.store.listGroups({}),
    ]);
    return { seats, groups };
  };

  router.get(
    '/v1/reporting/summary',
    route(async (req, res) => {
      await guard(req, lookerReportingReadPermission);
      const { seats, groups } = await seatsWithGroups();
      const active = groups.filter(g => g.active);
      const held = new Set(seats.map(s => `${s.groupId} ${s.userEmail}`));
      for (const r of await o.store.listRequests({ statuses: ['approved'] })) {
        if (r.requestType !== 'revoke') {
          held.add(`${r.groupId} ${r.targetEmail}`);
        }
      }
      const unseated = (await o.store.listSightings()).filter(
        m =>
          active.some(g => g.id === m.groupId) &&
          !held.has(`${m.groupId} ${m.userEmail}`),
      );
      res.json({
        ...summariseSeats(
          seats.map(dated).map(s => ({
            groupId: s.groupId,
            idleDays: s.idleDays ?? null,
            activity: s.activity,
            activityReadAt: s.activityReadAt,
            status: s.status,
          })),
          groups,
          o.config.tiers,
        ),
        unseatedMembers: summariseUnseated(unseated, active, o.config.tiers),
        overCap: await capsBelowHeld(o),
      });
    }),
  );

  router.get(
    '/v1/reporting/export.csv',
    route(async (req, res) => {
      await guard(req, lookerReportingReadPermission);
      const q = exportQuerySchema.parse(req.query);
      const { seats, groups } = await seatsWithGroups();
      const byId = new Map(groups.map(g => [g.id, g]));
      const rows = seats.map(dated).map(s => {
        const g = byId.get(s.groupId);
        return {
          env: g?.env,
          domain: g?.domain,
          costCenter: g?.costCenter,
          groupEmail: g?.groupEmail,
          tier: g?.roleTier,
          userEmail: s.userEmail,
          status: s.status,
          provisionedAt: s.provisionedAt,
          lastLoginAt: s.lastLoginAt,
          idleDays: s.idleDays,
          monthlyUnitCost: g ? unitCostOf(g.roleTier, o.config.tiers) : null,
          activityReadAt: s.activityReadAt,
          removalNotBefore: s.removalNotBefore,
          activity: s.activityLabel,
          lastQueryAt: s.lastQueryOlderThanHistory
            ? 'older than the history'
            : s.lastQueryAt,
        };
      });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="looker-seats.csv"',
      );
      const keys = Object.keys(rows[0] ?? emptyCsvRow) as Array<
        keyof (typeof rows)[number]
      >;
      toCsvStream(
        rows,
        keys.map(key => ({ key, header: key })),
        { delimiter: q.delimiter ?? ',' },
      ).pipe(res);
    }),
  );

  router.get(
    '/v1/drift',
    route(async (req, res) => {
      await guard(req, lookerAdminReadPermission);
      const q = driftQuerySchema.parse(req.query);
      res.json({ items: await o.store.listOpenFindings(q.env) });
    }),
  );

  // The same search by two methods: a `POST` for who filters on an address, which is never put in a URL.
  const searchAudit = async (req: Request, res: Response, input: unknown) => {
    await guard(req, lookerAdminReadPermission);
    const q = auditQuerySchema.parse(input);
    const page = await o.audit.list({
      ...q,
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
    });
    res.json(page);
  };
  router.get(
    '/v1/audit',
    route((req, res) => searchAudit(req, res, req.query)),
  );
  router.post(
    '/v1/audit/search',
    route((req, res) => searchAudit(req, res, req.body ?? {})),
  );

  router.post(
    '/v1/admin/sync',
    route(async (req, res) => {
      const { email } = await guard(req, lookerAdminManagePermission);
      writable();
      // Runs in the background ("Run now"); its outcome is read at `GET /v1/admin/jobs/{id}`.
      const { jobRunId } = await start(email);
      res.status(202).json({ jobRunId });
    }),
  );

  router.post(
    '/v1/admin/activity',
    route(async (req, res) => {
      const { email } = await guard(req, lookerAdminManagePermission);
      writable();
      if (!o.activity) {
        throw new HttpError(
          409,
          'INACTIVITY_OFF',
          'lookerCoreAdmin.inactivity.enabled is off',
        );
      }
      const { jobRunId } = await o.activity(email);
      res.status(202).json({ jobRunId });
    }),
  );

  router.get(
    '/v1/admin/adoption',
    route(async (req, res) => {
      await guard(req, lookerAdminManagePermission);
      res.json(await o.adoption.state());
    }),
  );

  router.post(
    '/v1/admin/adoption/prepare',
    route(async (req, res) => {
      const { email } = await guard(req, lookerAdminManagePermission);
      writable();
      const scope = adoptionScopeSchema.parse(req.body ?? {});
      const { jobRunId } = await o.adoption.prepare(email, scope);
      res.status(202).json({ id: jobRunId });
    }),
  );

  router.post(
    '/v1/admin/adoption',
    route(async (req, res) => {
      const { email } = await guard(req, lookerAdminManagePermission);
      writable();
      const body = adoptionConfirmBodySchema.parse(req.body);
      try {
        const { jobRunId } = await o.adoption.requestImport(email, body);
        res.status(202).json({ id: jobRunId });
      } catch (e) {
        if (!(e instanceof AdoptionRefused)) throw e;
        res.status(409).json(errorBody(e.code, e.message));
      }
    }),
  );

  router.post(
    '/v1/admin/adoption/undo',
    route(async (req, res) => {
      const { email } = await guard(req, lookerAdminManagePermission);
      writable();
      const scope = adoptionScopeSchema.parse(req.body ?? {});
      res.json(await o.adoption.undo(email, scope));
    }),
  );

  router.get(
    '/v1/admin/jobs',
    route(async (req, res) => {
      await guard(req, lookerAdminReadPermission);
      res.json({ items: (await o.store.listJobRuns()).map(withoutLists) });
    }),
  );

  router.get(
    '/v1/admin/jobs/:id',
    route(async (req, res) => {
      await guard(req, lookerAdminReadPermission);
      const run = await o.store.getJobRun(requestId(req));
      if (!run) throw new HttpError(404, 'NOT_FOUND', 'Unknown job run');
      res.json(withoutLists(run));
    }),
  );

  router.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const { status, body } = toErrorResponse(err);
      if (status >= 500) {
        o.logger.error(`REST v1 request failed: ${errorName(err)}`);
      }
      res.status(status).json(body);
    },
  );
  return router;
}

/** The API shape of a request (`accessRequestSchema`): the stored fields plus `decidedBy` and `reason`. */
function toDto({
  confirmedAt: _confirmed,
  addAttemptedAt: _attempted,
  undoes: _undoes,
  wasMember: _wasMember,
  ...r
}: StoredRequest) {
  return {
    ...r,
    decidedBy: r.approverEmail ?? null,
    reason: r.decisionReason ?? null,
  };
}

function toErrorResponse(err: unknown): { status: number; body: unknown } {
  if (err instanceof HttpError) {
    return { status: err.status, body: errorBody(err.code, err.message) };
  }
  if (err instanceof AccessError) {
    return { status: err.status, body: errorBody(err.code, err.message) };
  }
  if (err instanceof z.ZodError) {
    return {
      status: 400,
      body: errorBody(
        'INVALID_REQUEST',
        'Invalid request',
        zodErrorDetails(err),
      ),
    };
  }
  if (err instanceof ConflictError) {
    return { status: 409, body: errorBody('CONFLICT', err.message) };
  }
  const name = errorName(err);
  if (name === 'AuthenticationError') {
    return {
      status: 401,
      body: errorBody('UNAUTHENTICATED', 'Sign-in required'),
    };
  }
  if (name === 'NotAllowedError') {
    return { status: 403, body: errorBody('FORBIDDEN', 'Not allowed') };
  }
  // A suite error (identity, directory, Google client) keeps its own code, status and redacted envelope (SUITE.md §5).
  if (isGcpCoreError(err)) {
    return { status: err.status, body: toErrorBody(err) };
  }
  // express.json(): malformed or too large body (https://expressjs.com/en/api.html#express.json).
  const status = (err as { status?: unknown })?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return {
      status,
      body: errorBody('INVALID_REQUEST', 'Malformed request body'),
    };
  }
  return {
    status: 500,
    body: errorBody('INTERNAL', 'Internal error'),
  };
}

/** The class name of an error, never its message (it may carry an upstream payload). */
function errorName(e: unknown): string {
  return e instanceof Error ? e.name : 'unknown error';
}
