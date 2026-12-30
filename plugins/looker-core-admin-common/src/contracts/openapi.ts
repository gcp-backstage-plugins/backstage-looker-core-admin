import { z } from 'zod';
import {
  accessRequestSchema,
  adoptionConfirmBodySchema,
  adoptionScopeSchema,
  adoptionStartedSchema,
  adoptionStateSchema,
  adoptionUndoResponseSchema,
  approvalsResponseSchema,
  approveRequestBodySchema,
  auditQuerySchema,
  auditResponseSchema,
  cancelRequestBodySchema,
  contextResponseSchema,
  createRequestBodySchema,
  driftQuerySchema,
  driftResponseSchema,
  errorEnvelopeSchema,
  exportQuerySchema,
  groupsResponseSchema,
  healthResponseSchema,
  jobRunSchema,
  jobRunsResponseSchema,
  listGroupsQuerySchema,
  listRequestsQuerySchema,
  meResponseSchema,
  previewRequestBodySchema,
  previewResponseSchema,
  rejectRequestBodySchema,
  replacementBodySchema,
  reportingSummaryResponseSchema,
  requestsResponseSchema,
  syncResponseSchema,
  teamSeatsBodySchema,
  teamSeatsResponseSchema,
} from './v1';

// The OpenAPI 3.1 description of the REST API, generated from the Zod contracts (`yarn openapi:generate`) and
// committed in the backend package. Not exported by the package: scripts/openapi.cjs reads this file.

const jsonSchema = (schema: z.ZodType, io: 'input' | 'output') => {
  const { $schema, ...rest } = z.toJSONSchema(schema, { io });
  return rest;
};
const json = (schema: z.ZodType, io: 'input' | 'output' = 'output') => ({
  'application/json': { schema: jsonSchema(schema, io) },
});

interface Operation {
  summary: string;
  /** Permission checked by the route; absent: any signed-in user. */
  permission?: string;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** The route accepts no body at all. */
  bodyOptional?: boolean;
  status?: number;
  /** JSON answer; absent: the CSV export. */
  response?: z.ZodType;
}

function operation(path: string, o: Operation) {
  const parameters = [
    ...[...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    })),
    ...Object.entries(
      o.query
        ? (jsonSchema(o.query, 'input').properties as Record<string, unknown>)
        : {},
    ).map(([name, schema]) => ({
      name,
      in: 'query',
      required: false,
      schema,
    })),
  ];
  return {
    summary: o.summary,
    ...(o.permission ? { description: `Permission \`${o.permission}\`.` } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(o.body
      ? {
          requestBody: {
            required: !o.bodyOptional,
            content: json(o.body, 'input'),
          },
        }
      : {}),
    responses: {
      [o.status ?? 200]: {
        description: 'OK',
        content: o.response
          ? json(o.response)
          : { 'text/csv': { schema: { type: 'string' } } },
      },
      default: { $ref: '#/components/responses/Error' },
    },
  };
}

const routes: Array<['get' | 'post', string, Operation]> = [
  [
    'get',
    '/v1/context',
    {
      summary: 'What the screens need to draw themselves',
      response: contextResponseSchema,
    },
  ],
  [
    'get',
    '/v1/approvals',
    {
      summary: 'What the caller may decide, with the seats against the caps',
      permission: 'looker.request.approve',
      response: approvalsResponseSchema,
    },
  ],
  [
    'post',
    '/v1/team-seats',
    {
      summary:
        'The seats of a team, for its manager, administrators and reporting readers; members not for the latter',
      body: teamSeatsBodySchema,
      response: teamSeatsResponseSchema,
    },
  ],
  [
    'get',
    '/v1/me',
    { summary: "The caller's seats and requests", response: meResponseSchema },
  ],
  [
    'get',
    '/v1/groups',
    {
      summary: 'The active managed groups',
      query: listGroupsQuerySchema,
      response: groupsResponseSchema,
    },
  ],
  [
    'get',
    '/v1/requests',
    {
      summary: 'Access requests',
      permission: 'looker.request.read',
      query: listRequestsQuerySchema,
      response: requestsResponseSchema,
    },
  ],
  [
    'post',
    '/v1/requests',
    {
      summary:
        'Ask for or give up a seat. The configuration may require a longer justification',
      permission: 'looker.request.create',
      body: createRequestBodySchema,
      status: 201,
      response: accessRequestSchema,
    },
  ],
  [
    'post',
    '/v1/requests/preview',
    {
      summary: 'What filing a request for oneself would give; writes nothing',
      permission: 'looker.request.create',
      body: previewRequestBodySchema,
      response: previewResponseSchema,
    },
  ],
  [
    'post',
    '/v1/requests/{id}/withdraw',
    {
      summary: 'Give up a request still waiting',
      permission: 'looker.request.create',
      response: accessRequestSchema,
    },
  ],
  [
    'post',
    '/v1/requests/{id}/approve',
    {
      summary: 'Approve a pending request',
      permission: 'looker.request.approve',
      body: approveRequestBodySchema,
      bodyOptional: true,
      response: accessRequestSchema,
    },
  ],
  [
    'post',
    '/v1/requests/{id}/reject',
    {
      summary: 'Reject a pending request',
      permission: 'looker.request.approve',
      body: rejectRequestBodySchema,
      response: accessRequestSchema,
    },
  ],
  [
    'post',
    '/v1/requests/{id}/cancel',
    {
      summary: 'Close an approved grant or replacement',
      permission: 'looker.admin.manage',
      body: cancelRequestBodySchema,
      response: accessRequestSchema,
    },
  ],
  [
    'get',
    '/v1/admin/adoption',
    {
      summary: 'Where the preparation or import of the existing members stands',
      permission: 'looker.admin.manage',
      response: adoptionStateSchema,
    },
  ],
  [
    'post',
    '/v1/admin/adoption/prepare',
    {
      summary: 'Read who already has access and no seat, in the background',
      permission: 'looker.admin.manage',
      body: adoptionScopeSchema,
      status: 202,
      response: adoptionStartedSchema,
    },
  ],
  [
    'post',
    '/v1/admin/adoption',
    {
      summary:
        'Give a seat to the members of the list prepared, in the background',
      permission: 'looker.admin.manage',
      body: adoptionConfirmBodySchema,
      status: 202,
      response: adoptionStartedSchema,
    },
  ],
  [
    'post',
    '/v1/admin/adoption/undo',
    {
      summary: 'Forget the imported seats',
      permission: 'looker.admin.manage',
      body: adoptionScopeSchema,
      response: adoptionUndoResponseSchema,
    },
  ],
  [
    'post',
    '/v1/replacements',
    {
      summary: 'Replace a member of a group',
      permission: 'looker.user.replace',
      body: replacementBodySchema,
      status: 201,
      response: accessRequestSchema,
    },
  ],
  [
    'get',
    '/v1/reporting/summary',
    {
      summary: 'Seats and cost',
      permission: 'looker.reporting.read',
      response: reportingSummaryResponseSchema,
    },
  ],
  [
    'get',
    '/v1/reporting/export.csv',
    {
      summary: 'Seats as CSV',
      permission: 'looker.reporting.read',
      query: exportQuerySchema,
    },
  ],
  [
    'get',
    '/v1/drift',
    {
      summary: 'Open drift findings',
      permission: 'looker.admin.read',
      query: driftQuerySchema,
      response: driftResponseSchema,
    },
  ],
  [
    'get',
    '/v1/audit',
    {
      summary: 'The audit log, newest first',
      permission: 'looker.admin.read',
      query: auditQuerySchema,
      response: auditResponseSchema,
    },
  ],
  [
    'get',
    '/v1/admin/jobs',
    {
      summary: 'The latest job runs',
      permission: 'looker.admin.read',
      response: jobRunsResponseSchema,
    },
  ],
  [
    'get',
    '/v1/admin/jobs/{id}',
    {
      summary: 'What one run did',
      permission: 'looker.admin.read',
      response: jobRunSchema,
    },
  ],
  [
    'post',
    '/v1/audit/search',
    {
      summary: 'The same search, for who filters on an address',
      permission: 'looker.admin.read',
      body: auditQuerySchema,
      response: auditResponseSchema,
    },
  ],
  [
    'post',
    '/v1/admin/sync',
    {
      summary: 'Run the sync job now',
      permission: 'looker.admin.manage',
      status: 202,
      response: syncResponseSchema,
    },
  ],
  [
    'post',
    '/v1/admin/activity',
    {
      summary: 'Run the inactivity job now (409 when it is off)',
      permission: 'looker.admin.manage',
      status: 202,
      response: syncResponseSchema,
    },
  ],
];

/** The content of `openapi.json`. */
export function generateOpenApi(): string {
  const paths: Record<string, Record<string, unknown>> = {
    '/v1/health': {
      get: {
        summary: 'Liveness. Public',
        security: [],
        responses: {
          '200': { description: 'OK', content: json(healthResponseSchema) },
          '503': {
            description: 'Degraded: writes are refused',
            content: json(healthResponseSchema),
          },
        },
      },
    },
  };
  for (const [method, path, o] of routes) {
    paths[path] = { ...paths[path], [method]: operation(path, o) };
  }
  const document = {
    openapi: '3.1.0',
    info: {
      title: 'Looker core admin API',
      version: '1',
      description:
        'Served under /api/looker-core-admin. Every route but /v1/health needs a signed-in user.',
    },
    paths,
    components: {
      responses: {
        Error: {
          description: 'Refusal, in the suite error envelope',
          content: json(errorEnvelopeSchema),
        },
      },
    },
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
