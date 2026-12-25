import {
  accessRequestSchema,
  auditQuerySchema,
  auditResponseSchema,
  createRequestBodySchemaWith,
  driftResponseSchema,
  exportQuerySchema,
  healthResponseSchema,
  listRequestsQuerySchema,
  meResponseSchema,
  groupsResponseSchema,
  reportingSummaryResponseSchema,
  syncResponseSchema,
  approveRequestBodySchema,
  createRequestBodySchema,
  errorBody,
  errorEnvelopeSchema,
  listGroupsQuerySchema,
  rejectRequestBodySchema,
  replacementBodySchema,
  zodErrorDetails,
} from './v1';
import { z } from 'zod';

/** Key paths of the refusal, or `undefined` when the body is accepted. */
function refusedPaths(schema: z.ZodType, body: unknown): string[] | undefined {
  const r = schema.safeParse(body);
  return r.success ? undefined : zodErrorDetails(r.error).map(d => d.path);
}

describe('createRequestBodySchema', () => {
  it('accepts a grant with a justification and normalises the target e-mail', () => {
    expect(
      createRequestBodySchema.parse({
        requestType: 'grant',
        groupId: 'env-a:looker-alpha-viewers@example.com',
        targetEmail: ' User-001@Example.com ',
        justification: 'Quarterly finance dashboards',
      }),
    ).toEqual({
      requestType: 'grant',
      groupId: 'env-a:looker-alpha-viewers@example.com',
      targetEmail: 'user-001@example.com',
      justification: 'Quarterly finance dashboards',
    });
  });

  it.each([
    [
      'no justification',
      { requestType: 'grant', groupId: 'g' },
      'justification',
    ],
    [
      'blank justification',
      { requestType: 'grant', groupId: 'g', justification: '   ' },
      'justification',
    ],
    [
      'not an e-mail',
      {
        requestType: 'grant',
        groupId: 'g',
        justification: 'long enough text',
        targetEmail: 'nope',
      },
      'targetEmail',
    ],
    [
      'unknown request type',
      {
        requestType: 'replace',
        groupId: 'g',
        justification: 'long enough text',
      },
      'requestType',
    ],
    [
      'unknown field (strict)',
      {
        requestType: 'grant',
        groupId: 'g',
        justification: 'long enough text',
        extra: 1,
      },
      '',
    ],
  ])('refuses %s', (_name, body, field) => {
    expect(refusedPaths(createRequestBodySchema, body)).toContain(field);
  });
});

/**
 * Addresses gcp-core's Cloud Identity client refuses before any call (`celEmail`: `isValidEmail` and no quote), so a
 * request for them could never be carried out.
 */
const OUTSIDE_SUITE_FORMAT = [
  'jo-@example.com',
  '+tag@example.com',
  `${'a'.repeat(65)}@example.com`,
  'o!reilly@example.com',
  'user:jo@example.com',
  "o'reilly@example.com",
];

describe('request e-mails follow the format gcp-core Cloud Identity accepts (isValidEmail, no quote)', () => {
  it.each(OUTSIDE_SUITE_FORMAT)('refuses the target %s at creation', target => {
    expect(
      refusedPaths(createRequestBodySchema, {
        requestType: 'grant',
        groupId: 'g',
        justification: 'long enough text',
        targetEmail: target,
      }),
    ).toEqual(['targetEmail']);
  });

  it.each(OUTSIDE_SUITE_FORMAT)(
    'refuses %s on either side of a replacement',
    address => {
      const body = {
        groupId: 'g',
        outgoingUserEmail: 'user-001@example.com',
        incomingUserEmail: address,
        reason: 'Team change in March',
      };
      expect(refusedPaths(replacementBodySchema, body)).toEqual([
        'incomingUserEmail',
      ]);
      expect(
        refusedPaths(replacementBodySchema, {
          ...body,
          incomingUserEmail: 'user-002@example.com',
          outgoingUserEmail: address,
        }),
      ).toEqual(['outgoingUserEmail']);
    },
  );

  it('accepts a 64-character local part, a dot, a plus and an underscore, as gcp-core does', () => {
    for (const target of [
      `${'a'.repeat(64)}@example.com`,
      'jo.doe+tag_1@example.com',
    ]) {
      expect(
        refusedPaths(createRequestBodySchema, {
          requestType: 'grant',
          groupId: 'g',
          justification: 'long enough text',
          targetEmail: target,
        }),
      ).toBeUndefined();
    }
  });

  it('still reads a stored request whose address predates the stricter format (tolerant response)', () => {
    expect(
      accessRequestSchema.safeParse({
        id: 'r1',
        requestType: 'grant',
        requesterEmail: 'jo-@example.com',
        targetEmail: 'jo-@example.com',
        groupId: 'g',
        status: 'failed',
        createdAt: '2026-01-01T00:00:00.000Z',
      }).success,
    ).toBe(true);
  });
});

describe('decision bodies', () => {
  it('requires a reason to reject', () => {
    expect(rejectRequestBodySchema.safeParse({}).success).toBe(false);
    expect(rejectRequestBodySchema.safeParse({ reason: '  ' }).success).toBe(
      false,
    );
    expect(
      rejectRequestBodySchema.parse({ reason: 'No budget this quarter' }),
    ).toEqual({ reason: 'No budget this quarter' });
  });

  it('accepts an approval with or without a comment', () => {
    expect(approveRequestBodySchema.parse({})).toEqual({});
    expect(approveRequestBodySchema.parse({ comment: 'ok' })).toEqual({
      comment: 'ok',
    });
  });
});

describe('replacementBodySchema', () => {
  const body = {
    groupId: 'g',
    outgoingUserEmail: 'user-001@example.com',
    incomingUserEmail: 'user-002@example.com',
    reason: 'Team change in March',
  };

  it('accepts a replacement', () => {
    expect(replacementBodySchema.parse(body)).toEqual(body);
  });

  it('refuses the same person on both sides, case-insensitively', () => {
    expect(
      refusedPaths(replacementBodySchema, {
        ...body,
        incomingUserEmail: 'USER-001@example.com',
      }),
    ).toEqual(['incomingUserEmail']);
  });
});

describe('listGroupsQuerySchema', () => {
  it('accepts the optional filters only', () => {
    expect(listGroupsQuerySchema.parse({ env: 'env-a' })).toEqual({
      env: 'env-a',
    });
    expect(listGroupsQuerySchema.safeParse({ env: ['a', 'b'] }).success).toBe(
      false,
    );
  });
});

describe('responses are tolerant (forward compatible)', () => {
  it('keeps parsing an access request with an unknown field', () => {
    const parsed = accessRequestSchema.parse({
      id: 'r1',
      requestType: 'grant',
      requesterEmail: 'user-001@example.com',
      targetEmail: 'user-001@example.com',
      groupId: 'g',
      justification: 'long enough text',
      status: 'queued',
      queuePosition: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      newFieldFromLaterVersion: true,
    });
    expect(parsed.status).toBe('queued');
  });
});

describe('error envelope', () => {
  it('builds the suite envelope', () => {
    const body = errorBody('INVALID_REQUEST', 'Invalid request body', [
      { path: 'reason', message: 'Required' },
    ]);
    expect(body).toEqual({
      error: {
        code: 'INVALID_REQUEST',
        message: 'Invalid request body',
        details: [{ path: 'reason', message: 'Required' }],
      },
    });
    expect(errorEnvelopeSchema.parse(body)).toEqual(body);
    expect(errorBody('NOT_FOUND', 'No such request')).toEqual({
      error: { code: 'NOT_FOUND', message: 'No such request' },
    });
  });
});

describe('every request schema is strict', () => {
  it.each([
    [
      'create request',
      createRequestBodySchema,
      { requestType: 'grant', groupId: 'g', justification: 'x' },
    ],
    ['approve', approveRequestBodySchema, {}],
    ['reject', rejectRequestBodySchema, { reason: 'No budget' }],
    [
      'replacement',
      replacementBodySchema,
      {
        groupId: 'g',
        outgoingUserEmail: 'user-001@example.com',
        incomingUserEmail: 'user-002@example.com',
        reason: 'Team change',
      },
    ],
    ['groups query', listGroupsQuerySchema, { env: 'env-a' }],
    ['requests query', listRequestsQuerySchema, { scope: 'mine' }],
    ['failed requests query', listRequestsQuerySchema, { status: 'failed' }],
    ['audit query', auditQuerySchema, { actor: 'user-001@example.com' }],
    ['export query', exportQuerySchema, { delimiter: ';' }],
  ] as const)(
    '%s: accepts the valid body and refuses an unknown field',
    (_n, schema, valid) => {
      expect((schema as z.ZodType).safeParse(valid).success).toBe(true);
      expect(
        refusedPaths(schema as z.ZodType, { ...valid, unexpected: 1 }),
      ).toEqual(['']);
    },
  );
});

describe('query filters of spec §5.2', () => {
  it('filters groups by catalog entity', () => {
    expect(
      listGroupsQuerySchema.parse({
        catalogEntityRef: 'group:default/team-alpha',
      }),
    ).toEqual({
      catalogEntityRef: 'group:default/team-alpha',
    });
  });

  it('reads audit paging from query strings, with bounds', () => {
    expect(
      auditQuerySchema.parse({
        limit: '20',
        offset: '40',
        from: '2026-01-01T00:00:00Z',
      }),
    ).toEqual({
      limit: 20,
      offset: 40,
      from: '2026-01-01T00:00:00Z',
    });
    expect(refusedPaths(auditQuerySchema, { limit: '5000' })).toEqual([
      'limit',
    ]);
    expect(refusedPaths(auditQuerySchema, { from: 'yesterday' })).toEqual([
      'from',
    ]);
  });
});

describe('justification minimum comes from configuration', () => {
  it('is mandatory by default and follows the configured minimum', () => {
    const body = { requestType: 'grant', groupId: 'g' };
    expect(
      refusedPaths(createRequestBodySchema, { ...body, justification: '  ' }),
    ).toEqual(['justification']);
    expect(
      refusedPaths(createRequestBodySchema, { ...body, justification: 'ok' }),
    ).toBeUndefined();
    expect(
      refusedPaths(createRequestBodySchemaWith(20), {
        ...body,
        justification: 'too short',
      }),
    ).toEqual(['justification']);
  });
});

describe('every response schema tolerates new fields', () => {
  const request = {
    id: 'r1',
    requestType: 'grant',
    requesterEmail: 'user-001@example.com',
    targetEmail: 'user-001@example.com',
    groupId: 'g',
    status: 'queued',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const group = {
    id: 'env-a:g@example.com',
    env: 'env-a',
    domain: 'domain-alpha',
    roleTier: 'viewer',
    groupEmail: 'g@example.com',
    preApproved: false,
    active: true,
  };
  const row = {
    key: 'k',
    seats: 1,
    idleOver30: 0,
    idleOver60: 0,
    monthlyCost: null,
    annualCost: null,
    unpricedSeats: 1,
  };
  it.each([
    ['health', healthResponseSchema, { status: 'ok' }],
    [
      'me',
      meResponseSchema,
      { email: 'user-001@example.com', seats: [], requests: [request] },
    ],
    ['groups', groupsResponseSchema, { items: [group] }],
    [
      'reporting summary',
      reportingSummaryResponseSchema,
      {
        byTier: [
          { ...row, licenceTier: 'viewer', cap: null, utilisation: null },
        ],
        byDomain: [row],
        byCostCenter: [row],
        totals: row,
      },
    ],
    [
      'drift',
      driftResponseSchema,
      {
        items: [
          {
            id: 1,
            env: 'env-a',
            type: 'unmanaged_looker_user',
            subjectEmail: 'user-009@example.com',
            details: {},
            firstSeenAt: '2026-01-01T00:00:00.000Z',
            lastSeenAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    ],
    [
      'audit',
      auditResponseSchema,
      {
        items: [
          {
            id: 1,
            occurredAt: '2026-01-01T00:00:00.000Z',
            actor: 'user-001@example.com',
            action: 'looker.request.create',
            target: 'user-001@example.com',
            dryRun: false,
          },
        ],
        total: 1,
      },
    ],
    ['sync', syncResponseSchema, { jobRunId: 'run-1' }],
  ] as const)('%s', (_n, schema, body) => {
    expect(
      (schema as z.ZodType).safeParse({ ...body, addedLater: true }).success,
    ).toBe(true);
  });
});

describe('environment filter and breakdown (#64)', () => {
  const row = {
    key: 'env-a',
    seats: 1,
    idleOver30: 0,
    idleOver60: 0,
    monthlyCost: null,
    annualCost: null,
    unpricedSeats: 1,
  };
  const olderServer = {
    byTier: [],
    byDomain: [],
    byCostCenter: [],
    totals: row,
  };

  it('accepts env on the requests query, not a blank one', () => {
    expect(listRequestsQuerySchema.parse({ env: 'env-a' })).toEqual({
      env: 'env-a',
    });
    expect(refusedPaths(listRequestsQuerySchema, { env: ' ' })).toEqual([
      'env',
    ]);
  });

  it('reads the summary of a server with and without the breakdown', () => {
    expect(
      reportingSummaryResponseSchema.parse(olderServer).byEnvironment,
    ).toBeUndefined();
    expect(
      reportingSummaryResponseSchema.parse({
        ...olderServer,
        byEnvironment: [row],
      }).byEnvironment,
    ).toEqual([row]);
    expect(
      refusedPaths(reportingSummaryResponseSchema, {
        ...olderServer,
        byEnvironment: [{ key: 'env-a' }],
      }),
    ).toContain('byEnvironment.0.seats');
  });
});
