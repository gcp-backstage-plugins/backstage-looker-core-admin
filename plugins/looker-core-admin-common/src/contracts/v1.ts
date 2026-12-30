/**
 * REST contract of `/api/looker-core-admin/v1` (SUITE.md §5: Zod on every payload, error envelope
 * `{ error: { code, message, details? } }`).
 *
 * Request bodies are strict: an unknown field is refused, so a typo never passes silently. Response
 * schemas are loose: a client built against this version keeps parsing the answers of a later
 * server that added fields (persistence rule, CONVENTIONS.md).
 */
import { z } from 'zod';
import {
  isSuiteEmail,
  normalizeEmail,
  type RequestStatus,
} from '../model/types';
import { LOOKER_CORE_ADMIN_DEFAULTS } from '../config/readConfig';

/** An e-mail read from an answer or a filter: tolerant, so rows stored before a stricter format still parse. */
const email = z
  .string()
  .transform(normalizeEmail)
  .pipe(z.email({ message: 'Invalid e-mail address' }));

/**
 * An e-mail a request body asks the plugin to write to Cloud Identity: one gcp-core's Cloud Identity client accepts
 * (`isSuiteEmail`: the suite's format, gcp-core `isValidEmail`, SUITE.md §5 "Identity", without a quote). Refused
 * here with a 400, so an address that write would refuse never takes a seat. An IAM prefix (`user:`), which `isValidEmail`
 * strips before it checks, is refused: the value is stored as given.
 */
const requestEmail = z
  .string()
  .transform(normalizeEmail)
  .refine(isSuiteEmail, { message: 'Invalid e-mail address' });

const nonBlank = (max: number) =>
  z.string().trim().min(1, { message: 'Required' }).max(max);

/** @public */
export const requestTypeSchema = z.enum(['grant', 'revoke']);

/**
 * Body of `POST /v1/requests` with the configured minimum justification length (spec §4.1: the business
 * justification is mandatory; `lookerCoreAdmin.governance.minJustificationLength`, default 1).
 * `targetEmail` defaults to the signed-in user server-side.
 *
 * @public
 */
export function createRequestBodySchemaWith(minJustificationLength: number) {
  return z.strictObject({
    requestType: requestTypeSchema,
    groupId: nonBlank(320),
    targetEmail: requestEmail.optional(),
    justification: z
      .string()
      .trim()
      .min(minJustificationLength, {
        message:
          minJustificationLength <= 1
            ? 'Required'
            : `At least ${minJustificationLength} characters`,
      })
      .max(2000),
    ticketRef: nonBlank(200).optional(),
  });
}

/** Body of `POST /v1/requests` with the default minimum (a non-blank justification). @public */
export const createRequestBodySchema = createRequestBodySchemaWith(
  LOOKER_CORE_ADMIN_DEFAULTS.minJustificationLength,
);
/** @public */
export type CreateRequestBody = z.infer<typeof createRequestBodySchema>;

/** Body of `POST /v1/requests/preview`: the group one would ask for, for oneself. @public */
export const previewRequestBodySchema = z.strictObject({
  groupId: nonBlank(320),
});

/** `POST /v1/requests/preview`: the answer of the rules, before anything is filed. @public */
export const previewResponseSchema = z.looseObject({
  outcome: z.string(),
  reason: z.string().optional(),
  queuePosition: z.number().int().positive().optional(),
});
/** @public */
export type PreviewResponse = z.infer<typeof previewResponseSchema>;

/** Body of `POST /v1/requests/{id}/approve`. @public */
export const approveRequestBodySchema = z.strictObject({
  comment: nonBlank(2000).optional(),
});
/** @public */
export type ApproveRequestBody = z.infer<typeof approveRequestBodySchema>;

/** Body of `POST /v1/requests/{id}/reject`: a reason is required. @public */
export const rejectRequestBodySchema = z.strictObject({
  reason: nonBlank(2000),
});
/** @public */
export type RejectRequestBody = z.infer<typeof rejectRequestBodySchema>;

/** Body of `POST /v1/requests/{id}/cancel`: a reason is required. @public */
export const cancelRequestBodySchema = z.strictObject({
  reason: nonBlank(2000),
});
/** @public */
export type CancelRequestBody = z.infer<typeof cancelRequestBodySchema>;

/** Body of `POST /v1/replacements` (spec §4.1 `looker-core:access:replace-user`, §5.2). @public */
export const replacementBodySchema = z
  .strictObject({
    groupId: nonBlank(320),
    outgoingUserEmail: requestEmail,
    incomingUserEmail: requestEmail,
    reason: nonBlank(2000),
    ticketRef: nonBlank(200).optional(),
  })
  .refine(b => b.outgoingUserEmail !== b.incomingUserEmail, {
    message: 'The incoming user must differ from the outgoing user',
    path: ['incomingUserEmail'],
  });
/** @public */
export type ReplacementBody = z.infer<typeof replacementBodySchema>;

/** Query of `GET /v1/groups` (spec §5.2 filters). @public */
export const listGroupsQuerySchema = z.strictObject({
  env: nonBlank(64).optional(),
  domain: nonBlank(200).optional(),
  catalogEntityRef: nonBlank(400).optional(),
});
/** @public */
export type ListGroupsQuery = z.infer<typeof listGroupsQuerySchema>;

/** Every request status (`RequestStatus`), the one list the filter and the response schema share. */
const knownRequestStatuses = [
  'pending_approval',
  'queued',
  'approved',
  'rejected',
  'provisioned',
  'revoked',
  'failed',
  'withdrawn',
] as const satisfies readonly RequestStatus[];
// A status added to `RequestStatus` but not here fails to compile.
const allRequestStatusesListed: Exclude<
  RequestStatus,
  (typeof knownRequestStatuses)[number]
> extends never
  ? true
  : never = true;
void allRequestStatusesListed;

/** Query of `GET /v1/requests`: the caller's own, those of groups they manage, or all (admins). @public */
export const listRequestsQuerySchema = z.strictObject({
  scope: z.enum(['mine', 'managed', 'all']).optional(),
  status: z.enum(knownRequestStatuses).optional(),
  /** Environment of the request's group; an unknown id matches nothing. */
  env: nonBlank(64).optional(),
});
/** @public */
export type ListRequestsQuery = z.infer<typeof listRequestsQuerySchema>;

const isoDate = z.iso.datetime({
  offset: true,
  message: 'Must be an ISO 8601 date-time',
});
const pageInt = (max: number) => z.coerce.number().int().min(0).max(max);

/** The actor of what a job does. */
const systemActor = z.string().regex(/^system:[a-z0-9-]+$/);

/** Query of `GET /v1/audit` (spec §4.4: actor, target, action, group, date range; paginated). @public */
export const auditQuerySchema = z.strictObject({
  actor: z.union([email, systemActor]).optional(),
  target: email.optional(),
  action: nonBlank(128).optional(),
  groupId: nonBlank(400).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: pageInt(1000).optional(),
  offset: pageInt(1_000_000).optional(),
});
/** @public */
export type AuditQuery = z.infer<typeof auditQuerySchema>;

/** Which groups an adoption covers: one environment, one tier, or everything. @public */
export const adoptionScopeSchema = z.strictObject({
  env: nonBlank(64).optional(),
  tier: nonBlank(64).optional(),
});
/** @public */
export type AdoptionScope = z.infer<typeof adoptionScopeSchema>;

/** Body of `POST /v1/admin/adoption`: the digest of the list read, and the accounts to leave out. @public */
export const adoptionConfirmBodySchema = z.strictObject({
  env: nonBlank(64).optional(),
  tier: nonBlank(64).optional(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  exclude: z.array(nonBlank(320)).max(1000).optional(),
});
/** @public */
export type AdoptionConfirmBody = z.infer<typeof adoptionConfirmBodySchema>;

const adoptionMember = { groupId: z.string(), email: z.string() };
const adoptionFigures = z.looseObject({
  id: z.string(),
  cap: z.number().nullable(),
  held: z.number(),
  toImport: z.number(),
  over: z.number(),
});

/** A member who is given no seat, and why. @public */
export const adoptionLeftOutSchema = z.looseObject({
  ...adoptionMember,
  reason: z.enum([
    'nested_group',
    'service_account',
    'not_a_user',
    'external_domain',
    'inactive_in_directory',
    'unknown_to_directory',
    'request_open',
    'removal_pending',
  ]),
});
/** @public */
export type AdoptionLeftOut = z.infer<typeof adoptionLeftOutSchema>;

/** The list of an adoption. @public */
export const adoptionPreviewSchema = z.looseObject({
  digest: z.string(),
  members: z.array(z.looseObject(adoptionMember)),
  leftOut: z.array(adoptionLeftOutSchema),
  alreadySeated: z.number(),
  unreadGroups: z.array(z.string()),
  severalGroups: z.array(
    z.looseObject({ email: z.string(), groupIds: z.array(z.string()) }),
  ),
  groups: z.array(adoptionFigures),
  tiers: z.array(adoptionFigures),
});
/** @public */
export type AdoptionPreview = z.infer<typeof adoptionPreviewSchema>;

/** Answer of `GET /v1/admin/adoption`: where the latest preparation or import stands. @public */
export const adoptionStateSchema = z.looseObject({
  state: z.enum(['none', 'running', 'prepared', 'done', 'failed']),
  id: z.string().optional(),
  by: z.string().nullish(),
  finishedAt: z.string().nullish(),
  /** With `failed`. */
  error: z.string().optional(),
  doing: z.enum(['prepare', 'import']).optional(),
  /** With `prepared`: the list, and whether it is shown again because it changed under an import. */
  preview: adoptionPreviewSchema.optional(),
  changed: z.boolean().optional(),
  /** With `done`. */
  imported: z.number().optional(),
  /** Addresses to leave out that matched nobody on the list. */
  unmatched: z.array(z.string()).optional(),
});
/** @public */
export type AdoptionState = z.infer<typeof adoptionStateSchema>;

/** Answer of the routes that start a run of the adoption. @public */
export const adoptionStartedSchema = z.looseObject({ id: z.string() });

/** Answer of `POST /v1/admin/adoption/undo`. @public */
export const adoptionUndoResponseSchema = z.looseObject({
  removed: z.number(),
  kept: z.array(
    z.looseObject({
      ...adoptionMember,
      reason: z.enum(['warned', 'request_open']),
    }),
  ),
});

/** Query of `GET /v1/drift`. @public */
export const driftQuerySchema = z.strictObject({
  env: nonBlank(64).optional(),
});

/** Query of `GET /v1/reporting/export.csv` (SUITE.md §5 CSV: `;` or `,`). @public */
export const exportQuerySchema = z.strictObject({
  delimiter: z.enum([';', ',']).optional(),
});
/** @public */
export type ExportQuery = z.infer<typeof exportQuerySchema>;

/** An access request as returned by the API (tolerant). @public */
export const accessRequestSchema = z.looseObject({
  id: z.string(),
  requestType: z.string(),
  // A removal a job files is requested by `system:<job>`, not by a person.
  requesterEmail: z.union([email, systemActor]),
  targetEmail: email,
  groupId: z.string(),
  justification: z.string().optional(),
  // A later server may add a status: keep it as a string rather than fail the whole page.
  status: z.union([z.enum(knownRequestStatuses), z.string()]),
  queuePosition: z.number().int().positive().nullish(),
  createdAt: z.string(),
  decidedAt: z.string().nullish(),
  decidedBy: z.string().nullish(),
  reason: z.string().nullish(),
  /** On a waiting request of one's own: a limit is below the seats held, so nothing frees for it yet. */
  capBelowHeld: z.boolean().optional(),
});
/** @public */
export type AccessRequestDto = z.infer<typeof accessRequestSchema>;

/** A managed group as returned by the API. @public */
export const managedGroupSchema = z.looseObject({
  id: z.string(),
  env: z.string(),
  domain: z.string(),
  costCenter: z.string().optional(),
  catalogEntityRef: z.string().optional(),
  roleTier: z.string(),
  groupEmail: email,
  managerEmail: email.optional(),
  preApproved: z.boolean(),
  seatCap: z.number().int().nullish(),
  active: z.boolean(),
});

/** A seat as returned by the API. @public */
export const seatSchema = z.looseObject({
  id: z.string(),
  groupId: z.string(),
  userEmail: email,
  status: z.string(),
  provisionedAt: z.string(),
  lastLoginAt: z.string().nullish(),
  idleDays: z.number().nullish(),
  queries30d: z.number().nullish(),
  lastQueryAt: z.string().nullish(),
  /** `read`, `old` (past `sync.maxReadAgeDays`: no idle days nor query count) or `not_read`. */
  activity: z.string().optional(),
  /** The same in words: `old, last read on …`. */
  activityLabel: z.string().optional(),
  activityReadAt: z.string().nullish(),
  lastQueryOlderThanHistory: z.boolean().optional(),
  /** When the holder of an inactive seat was last warned (#21). */
  warnedAt: z.string().optional(),
  /** The first day the seat may be removed, as told to its holder. */
  removalNotBefore: z.string().optional(),
});

/** `GET /v1/health` (public). @public */
export const healthResponseSchema = z.looseObject({
  status: z.union([z.enum(['ok', 'degraded']), z.string()]),
});

/**
 * `GET /v1/context`: what the screens need to draw themselves for the signed-in user. Never a secret, never an
 * address. The permissions say what to show; every route checks its own.
 *
 * @public
 */
export const contextResponseSchema = z.looseObject({
  shadowMode: z.boolean(),
  /** The label of the unit costs (`lookerCoreAdmin.currency`), when one is configured. */
  currency: z.string().optional(),
  minJustificationLength: z.number().int(),
  environments: z.array(
    z.looseObject({
      id: z.string(),
      name: z.string(),
      url: z.string(),
      shadowMode: z.boolean(),
    }),
  ),
  tiers: z.array(
    z.looseObject({
      id: z.string(),
      displayName: z.string(),
      licenceTier: z.string(),
      requiresApproval: z.boolean(),
      /** The group manager may approve requests of this tier. */
      managerApproves: z.boolean().optional(),
    }),
  ),
  permissions: z.looseObject({
    request: z.boolean(),
    readRequests: z.boolean(),
    approve: z.boolean(),
    replace: z.boolean(),
    report: z.boolean(),
    readAdmin: z.boolean(),
    manage: z.boolean(),
  }),
  /** The user is the manager of a group, or a default approver. */
  decides: z.boolean(),
});
/** @public */
export type LookerContext = z.infer<typeof contextResponseSchema>;

/**
 * Body of `POST /v1/team-seats`: how a catalog entity names its team, by any of its domain, its groups' addresses or
 * its entity reference.
 *
 * @public
 */
export const teamSeatsBodySchema = z
  .strictObject({
    entityRef: nonBlank(400).optional(),
    domain: nonBlank(200).optional(),
    groupEmails: z.array(email).max(100).optional(),
  })
  .refine(b => b.entityRef || b.domain || b.groupEmails?.length, {
    message: 'Name the team',
  });
/** @public */
export type TeamSeatsBody = z.infer<typeof teamSeatsBodySchema>;

/** `POST /v1/team-seats`: the groups the caller may see; members only for who may know them. @public */
export const teamSeatsResponseSchema = z.looseObject({
  groups: z.array(
    z.looseObject({
      id: z.string(),
      env: z.string(),
      domain: z.string(),
      roleTier: z.string(),
      groupEmail: email,
      seats: z.number().int(),
      seatCap: z.number().int().optional(),
      idleOver30: z.number().int(),
      /** Seats whose activity was not read, or read too long ago: they are not counted as idle nor as active. */
      activityNotRead: z.number().int().optional(),
      monthlyCost: z.number().nullable(),
      canReplace: z.boolean(),
      members: z
        .array(
          z.looseObject({
            userEmail: email,
            provisionedAt: z.string(),
            lastLoginAt: z.string().optional(),
            lastQueryAt: z.string().optional(),
            idleDays: z.number().optional(),
            activity: z.string().optional(),
            activityLabel: z.string().optional(),
            lastQueryOlderThanHistory: z.boolean().optional(),
          }),
        )
        .optional(),
    }),
  ),
  /** Groups of the team the caller may not see. */
  hidden: z.number().int(),
});
/** @public */
export type TeamSeats = z.infer<typeof teamSeatsResponseSchema>;

/** `GET /v1/me`: the caller's seats and requests with queue positions. @public */
export const meResponseSchema = z.looseObject({
  email,
  seats: z.array(seatSchema),
  requests: z.array(accessRequestSchema),
});

/** @public */
export type MeResponse = z.infer<typeof meResponseSchema>;
/** @public */
export type SeatDto = z.infer<typeof seatSchema>;

/** `GET /v1/groups`. @public */
export const groupsResponseSchema = z.looseObject({
  items: z.array(managedGroupSchema),
});

/** `GET /v1/requests`. @public */
export const requestsResponseSchema = z.looseObject({
  items: z.array(accessRequestSchema),
});

const seatRowSchema = z.looseObject({
  key: z.string(),
  seats: z.number(),
  idleOver30: z.number(),
  idleOver60: z.number(),
  // Absent from the answer of a server older than this field.
  activityNotRead: z.number().optional(),
  activityOld: z.number().optional(),
  oldestReadAt: z.string().nullish(),
  monthlyCost: z.number().nullable(),
  annualCost: z.number().nullable(),
  unpricedSeats: z.number(),
});

/** `GET /v1/approvals`: what the caller may decide, with the seats taken against the caps. @public */
export const approvalsResponseSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      request: accessRequestSchema,
      group: managedGroupSchema,
      seats: z.looseObject({
        used: z.number().int(),
        cap: z.number().int().optional(),
        /** Absent for a group manager when the tier has no cap: the other groups are not theirs. */
        tierUsed: z.number().int().optional(),
        tierCap: z.number().int().optional(),
      }),
    }),
  ),
});
/** @public */
export type ApprovalsResponse = z.infer<typeof approvalsResponseSchema>;

/** `GET /v1/reporting/summary` (the cost engine's `SeatSummary`). @public */
export const reportingSummaryResponseSchema = z.looseObject({
  /** Members of the managed groups without a seat: what they would cost beside the seats. */
  unseatedMembers: z
    .looseObject({
      count: z.number(),
      monthlyCost: z.number().nullable(),
      annualCost: z.number().nullable(),
      unpriced: z.number(),
      readAt: z.string().nullable(),
    })
    .optional(),
  byTier: z.array(
    seatRowSchema.extend({
      licenceTier: z.string(),
      cap: z.number().nullable(),
      utilisation: z.number().nullable(),
    }),
  ),
  /** Limits below the seats held: who waits behind one is served only once enough seats are given up. */
  overCap: z
    .array(
      z.looseObject({
        scope: z.enum(['group', 'tier']),
        id: z.string(),
        held: z.number(),
        cap: z.number(),
      }),
    )
    .optional(),
  byDomain: z.array(seatRowSchema),
  byCostCenter: z.array(seatRowSchema),
  // Absent from the answer of a server older than this field.
  byEnvironment: z.array(seatRowSchema).optional(),
  totals: seatRowSchema,
});

/** @public */
export type SummaryResponse = z.infer<typeof reportingSummaryResponseSchema>;

/** `GET /v1/drift`: open findings. @public */
export const driftResponseSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      id: z.number(),
      env: z.string(),
      type: z.string(),
      subjectEmail: email,
      details: z.record(z.string(), z.unknown()),
      firstSeenAt: z.string(),
      lastSeenAt: z.string(),
    }),
  ),
});

/** `GET /v1/audit`: a page of the append-only log, newest first. @public */
export const auditResponseSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      id: z.number(),
      occurredAt: z.string(),
      actor: z.string(),
      action: z.string(),
      target: z.string(),
      reason: z.string().optional(),
      ticketRef: z.string().optional(),
      dryRun: z.boolean(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  total: z.number().int(),
});

/** A run of a job, as `job_runs` records it. @public */
export const jobRunSchema = z.looseObject({
  id: z.string(),
  job: z.string(),
  trigger: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  outcome: z.string(),
  /** What the run read, did and could not read; counts, never an address. */
  summary: z.record(z.string(), z.unknown()).optional(),
});
/** @public */
export type JobRunDto = z.infer<typeof jobRunSchema>;
/** `GET /v1/admin/jobs`: the latest runs. @public */
export const jobRunsResponseSchema = z.looseObject({
  items: z.array(jobRunSchema),
});
/** @public */
export type AuditPage = z.infer<typeof auditResponseSchema>;
/** @public */
export type DriftResponse = z.infer<typeof driftResponseSchema>;

/** `POST /v1/admin/sync`: the job run started ("Run now", SUITE.md §5 Jobs). @public */
export const syncResponseSchema = z.looseObject({ jobRunId: z.string() });

/** One entry of `details` in the error envelope: a key path, never a submitted value. @public */
export const errorDetailSchema = z.looseObject({
  path: z.string(),
  message: z.string(),
});
/** @public */
export type ErrorDetail = z.infer<typeof errorDetailSchema>;

/** Error envelope of the suite (SUITE.md §5). @public */
export const errorEnvelopeSchema = z.looseObject({
  error: z.looseObject({
    code: z.string(),
    message: z.string(),
    details: z.array(errorDetailSchema).optional(),
  }),
});
/** @public */
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

/** Builds the error envelope. @public */
export function errorBody(
  code: string,
  message: string,
  details?: ErrorDetail[],
): ErrorEnvelope {
  return details === undefined
    ? { error: { code, message } }
    : { error: { code, message, details } };
}

/**
 * Turns a Zod error into envelope details: the dotted key path and the message only. The input
 * value is never echoed, so a mistyped secret or e-mail does not land in a response or a log.
 *
 * @public
 */
export function zodErrorDetails(error: z.ZodError): ErrorDetail[] {
  return error.issues.flatMap(issue => {
    if (issue.code === 'unrecognized_keys') {
      return [{ path: issue.path.join('.'), message: 'Unknown field' }];
    }
    return [{ path: issue.path.join('.'), message: issue.message }];
  });
}
