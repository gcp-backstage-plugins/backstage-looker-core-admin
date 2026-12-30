import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  mockCredentials,
  mockServices,
  TestDatabases,
} from '@backstage/backend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  errorEnvelopeSchema,
  readLookerCoreAdminConfig,
  type LookerCoreAdminConfig,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import express from 'express';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Knex } from 'knex';
import request from 'supertest';
import { createLookerAuditLog } from '../database/auditLog';
import { LookerStore } from '../database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from '../database/migrations';
import { AccessService } from './AccessService';
import { createMembershipWriter } from './membershipWriter';
import { createAdoption } from './adoption';
import { createRouter } from './router';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

const VIEW = 'env-a:looker-alpha-viewers@example.com';
const DEV = 'env-a:looker-alpha-developers@example.com';
const ALL = [
  'looker.request.create',
  'looker.request.read',
  'looker.request.approve',
  'looker.user.replace',
  'looker.reporting.read',
  'looker.admin.read',
  'looker.admin.manage',
];

function config(secondEnv = false, viewerUnitCost = 30): LookerCoreAdminConfig {
  const r = readLookerCoreAdminConfig(
    {
      shadowMode: false,
      environments: [
        {
          id: 'env-a',
          lookerBaseUrl: 'https://looker-a.example.test',
          authentication: 'google-oauth',
        },
        ...(secondEnv
          ? [
              {
                id: 'env-b',
                lookerBaseUrl: 'https://looker-b.example.test',
                authentication: 'google-oauth',
              },
            ]
          : []),
      ],
      providers: {
        cloudIdentity: { mode: 'google' },
        directory: { mode: 'gcp-core' },
      },
      tiers: {
        viewer: { monthlyUnitCost: viewerUnitCost },
        developer: {},
      },
      governance: {
        defaultApprovers: ['approver@example.com'],
        minJustificationLength: 5,
        managedGroups: [
          {
            env: 'env-a',
            domain: 'domain-gamma',
            roleTier: 'viewer',
            groupEmail: 'looker-gamma-viewers@example.com',
            managerEmail: 'other-manager@example.com',
            preApproved: true,
          },
          {
            env: 'env-a',
            domain: 'domain-alpha',
            roleTier: 'viewer',
            groupEmail: 'looker-alpha-viewers@example.com',
            managerEmail: 'manager@example.com',
            costCenter: '=cmd|calc',
            catalogEntityRef: 'group:default/alpha-viewers',
            preApproved: true,
            seatCap: 5,
          },
          {
            env: 'env-a',
            domain: 'domain-alpha',
            roleTier: 'developer',
            groupEmail: 'looker-alpha-developers@example.com',
            managerEmail: 'manager@example.com',
          },
          ...(secondEnv
            ? [
                {
                  env: 'env-b',
                  domain: 'domain-beta',
                  roleTier: 'viewer',
                  groupEmail: 'looker-beta-viewers@example.com',
                  managerEmail: 'manager@example.com',
                  preApproved: true,
                },
              ]
            : []),
        ],
      },
    },
    { production: false },
  );
  if (!r.configured || !r.config) throw new Error(JSON.stringify(r));
  return r.config;
}

const as = (user: string) => ({
  Authorization: mockCredentials.user.header(`user:default/${user}`),
});

const openapi = JSON.parse(
  readFileSync(resolve(__dirname, '../../openapi.json'), 'utf8'),
);

/**
 * Where `value` breaks a JSON Schema of openapi.json, as `path keyword`. Only the keywords the generator writes are
 * known: any other one is a violation, so the check cannot pass by not looking.
 */
function violations(schema: any, value: any, at = '$'): string[] {
  const types: Record<string, (v: any) => boolean> = {
    string: v => typeof v === 'string',
    number: v => typeof v === 'number',
    integer: v => Number.isInteger(v),
    boolean: v => typeof v === 'boolean',
    null: v => v === null,
    array: v => Array.isArray(v),
    object: v => !!v && typeof v === 'object' && !Array.isArray(v),
  };
  const found: string[] = [];
  for (const [keyword, rule] of Object.entries<any>(schema)) {
    let ok = true;
    if (keyword === 'type') {
      ok = [rule].flat().some((t: string) => types[t](value));
    } else if (keyword === 'enum') ok = rule.includes(value);
    else if (keyword === 'const') ok = value === rule;
    else if (keyword === 'anyOf') {
      ok = rule.some((s: any) => violations(s, value, at).length === 0);
    } else if (keyword === 'pattern') {
      ok = typeof value !== 'string' || new RegExp(rule).test(value);
    } else if (keyword === 'minimum') ok = !(value < rule);
    else if (keyword === 'maximum') ok = !(value > rule);
    else if (keyword === 'exclusiveMinimum') ok = !(value <= rule);
    else if (keyword === 'required') {
      ok = !types.object(value) || rule.every((k: string) => k in value);
    } else if (keyword === 'items' && types.array(value)) {
      value.forEach((v: any, i: number) =>
        found.push(...violations(rule, v, `${at}[${i}]`)),
      );
    } else if (keyword === 'properties' && types.object(value)) {
      for (const [name, sub] of Object.entries(rule)) {
        if (name in value) {
          found.push(...violations(sub, value[name], `${at}.${name}`));
        }
      }
    } else if (keyword === 'additionalProperties' && rule === false) {
      ok = Object.keys(value).every(k => k in (schema.properties ?? {}));
    } else if (
      ![
        'items',
        'properties',
        'additionalProperties',
        'propertyNames',
      ].includes(keyword) &&
      !['format', 'minLength', 'maxLength'].includes(keyword)
    ) {
      ok = false;
    }
    if (!ok) found.push(`${at} ${keyword}`);
  }
  return found;
}

describe.each(databases.eachSupportedId())('REST v1 on %p', databaseId => {
  let knex: Knex;
  beforeAll(async () => {
    knex = await databases.init(databaseId);
    await migrateLatest(knex);
  });

  async function setup(
    opts: {
      allowed?: string[];
      health?: 'ok' | 'degraded';
      writesRefused?: boolean;
      identityError?: Error;
      inactivityOff?: boolean;
      secondEnv?: boolean;
      inactive?: string[];
      viewerUnitCost?: number;
      /** The viewer tier is not the group manager's to approve. */
      notTheManagers?: boolean;
      /** The first environment is in shadow mode by its own setting. */
      shadowedEnv?: boolean;
    } = {},
  ) {
    for (const t of [
      LOOKER_TABLES.memberships,
      LOOKER_TABLES.requests,
      LOOKER_TABLES.groups,
      LOOKER_TABLES.audit,
      LOOKER_TABLES.jobRuns,
      LOOKER_TABLES.drift,
      LOOKER_TABLES.sightings,
    ]) {
      await knex(t).del();
    }
    const cfg = config(opts.secondEnv, opts.viewerUnitCost);
    if (opts.notTheManagers) cfg.tiers.viewer.managerCanApprove = false;
    if (opts.shadowedEnv) cfg.environments[0].shadowMode = true;
    const store = new LookerStore(knex);
    await store.syncManagedGroups(cfg.governance.managedGroups);
    const groups = createSimulatedCloudIdentityGroupsClient({
      'looker-alpha-viewers@example.com': [],
      'looker-alpha-developers@example.com': [],
      'looker-gamma-viewers@example.com': [],
      'looker-beta-viewers@example.com': [],
    });
    const audit = createLookerAuditLog(knex);
    const logger = mockServices.logger.mock();
    const writer = createMembershipWriter({
      groupsClient: groups,
      audit,
      logger,
      shadowModeFor: () => false,
      getGroup: id => store.getGroup(id),
    });
    const service = new AccessService({
      stillUnused: async () => 'unused',
      store,
      writer,
      config: cfg,
      activityOf: async email =>
        opts.inactive?.includes(email) ? 'inactive' : 'active',
      logger,
    });
    const allowed = new Set(opts.allowed ?? ALL);
    const permissions = mockServices.permissions.mock();
    permissions.authorize.mockImplementation(async reqs =>
      reqs.map(r => ({
        result: allowed.has(r.permission.name)
          ? AuthorizeResult.ALLOW
          : AuthorizeResult.DENY,
      })),
    );
    const router = await createRouter({
      httpAuth: mockServices.httpAuth(),
      permissions,
      identity: {
        // user:default/user-001 -> user-001@example.com
        emailOf: async c => {
          if (opts.identityError) throw opts.identityError;
          return `${c.principal.userEntityRef.split('/')[1]}@example.com`;
        },
      },
      logger,
      config: cfg,
      store,
      audit,
      service,
      adoption: createAdoption({
        store,
        config: cfg,
        groupsClient: groups,
        activitiesOf: async emails =>
          new Map(emails.map(e => [e, 'active' as const])),
        knex,
        logger,
      }),
      knex,
      health: () => opts.health ?? 'ok',
      ...(opts.inactivityOff
        ? {}
        : {
            activity: async () => ({
              jobRunId: '00000000-0000-4000-8000-000000000009',
            }),
          }),
      writesRefused: opts.writesRefused,
    });
    const app = express().use('/api/looker-core-admin', router);
    return { app, router, store, groups, permissions, knex };
  }

  it('takes over the members on the list confirmed, for an administrator only (#112)', async () => {
    const refused = await setup({
      allowed: ALL.filter(p => p !== 'looker.admin.manage'),
    });
    const path = '/api/looker-core-admin/v1/admin/adoption';
    for (const res of [
      await request(refused.app).get(path).set(as('user-009')),
      await request(refused.app)
        .post(`${path}/prepare`)
        .set(as('user-009'))
        .send({}),
      await request(refused.app).post(path).set(as('user-009')).send({}),
      await request(refused.app)
        .post(`${path}/undo`)
        .set(as('user-009'))
        .send({}),
    ]) {
      expect(res.status).toBe(403);
    }

    const h = await setup();
    await h.groups.addMember(
      'looker-alpha-viewers@example.com',
      'user-001@example.com',
    );
    const settled = async () => {
      for (let i = 0; i < 200; i += 1) {
        const res = await request(h.app).get(path).set(as('user-009'));
        if (res.body.state !== 'running') return res.body;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error('the run did not end');
    };
    const started = await request(h.app)
      .post(`${path}/prepare`)
      .set(as('user-009'))
      .send({});
    expect(started.status).toBe(202);
    const { preview } = await settled();
    expect(preview.members).toEqual([
      { groupId: VIEW, email: 'user-001@example.com' },
    ]);
    // The list holds names: not for who reads the job runs.
    const runs = await request(h.app)
      .get('/api/looker-core-admin/v1/admin/jobs')
      .set(as('user-009'));
    expect(JSON.stringify(runs.body)).not.toContain('user-001@example.com');
    const one = await request(h.app)
      .get(`/api/looker-core-admin/v1/admin/jobs/${started.body.id}`)
      .set(as('user-009'));
    expect(one.body.summary.preview).toBeUndefined();
    const stale = await request(h.app)
      .post(path)
      .set(as('user-009'))
      .send({ digest: '0'.repeat(64) });
    expect([stale.status, stale.body.error.code]).toEqual([
      409,
      'LIST_CHANGED',
    ]);
    const done = await request(h.app)
      .post(path)
      .set(as('user-009'))
      .send({ digest: preview.digest });
    expect(done.status).toBe(202);
    expect(await settled()).toMatchObject({ state: 'done', imported: 1 });
    const undone = await request(h.app)
      .post(`${path}/undo`)
      .set(as('user-009'))
      .send({});
    expect(undone.body).toEqual({ removed: 1, kept: [] });
    const bad = await request(h.app)
      .post(path)
      .set(as('user-009'))
      .send({ digest: 'x' });
    expect(bad.status).toBe(400);
  });

  it('gives a warned person the date they were told, and not the rest of the record', async () => {
    const { app, store } = await setup();
    await store.insertMembership({
      userEmail: 'user-001@example.com',
      groupId: VIEW,
      source: 'portal',
      provisionedAt: '2026-01-10T00:00:00.000Z',
      warn2SentAt: '2026-05-01T06:00:00.000Z',
      warning: {
        idleSince: '2026-03-01T00:00:00.000Z',
        removalNotBefore: '2026-05-16',
        warn2Days: 45,
        reclaimDays: 60,
      },
      status: 'idle_warned',
    });
    const me = await request(app)
      .get('/api/looker-core-admin/v1/me')
      .set(as('user-001'));
    const [seat] = me.body.seats;
    expect([seat.warnedAt, seat.removalNotBefore]).toEqual([
      '2026-05-01T06:00:00.000Z',
      '2026-05-16',
    ]);
    expect(seat).not.toHaveProperty('warning');
    expect(seat).not.toHaveProperty('warn2SentAt');
  });

  it('shows no date of a warning taken back, though it is remembered', async () => {
    const { app, store } = await setup();
    await store.insertMembership({
      userEmail: 'user-001@example.com',
      groupId: VIEW,
      source: 'portal',
      provisionedAt: '2026-01-10T00:00:00.000Z',
      warning: {
        idleSince: '2026-03-01T00:00:00.000Z',
        removalNotBefore: '2026-05-16',
        warn2Days: 45,
        reclaimDays: 60,
      },
      status: 'active',
    });
    const me = await request(app)
      .get('/api/looker-core-admin/v1/me')
      .set(as('user-001'));
    const [seat] = me.body.seats;
    expect(seat).not.toHaveProperty('removalNotBefore');
    expect(seat).not.toHaveProperty('warnedAt');
  });

  it('runs the inactivity job on demand, and says when it is off', async () => {
    const run = async (inactivityOff: boolean) => {
      const { app } = await setup({ inactivityOff });
      return request(app)
        .post('/api/looker-core-admin/v1/admin/activity')
        .set(as('manager'));
    };
    const on = await run(false);
    expect([on.status, on.body.jobRunId]).toEqual([
      202,
      '00000000-0000-4000-8000-000000000009',
    ]);
    const off = await run(true);
    expect([off.status, off.body.error.code]).toEqual([409, 'INACTIVITY_OFF']);
  });

  const grant = (groupId = VIEW, extra: Record<string, unknown> = {}) => ({
    requestType: 'grant',
    groupId,
    justification: 'Quarterly dashboards',
    ...extra,
  });

  const envelope = (body: unknown) =>
    expect(errorEnvelopeSchema.safeParse(body).success).toBe(true);

  it('serves health without credentials and reports a degraded state', async () => {
    const ok = await setup();
    expect(
      (await request(ok.app).get('/api/looker-core-admin/v1/health')).body,
    ).toEqual({ status: 'ok' });
    const bad = await setup({ health: 'degraded' });
    const res = await request(bad.app).get('/api/looker-core-admin/v1/health');
    expect([res.status, res.body]).toEqual([503, { status: 'degraded' }]);
  });

  it.each([
    ['get', '/v1/me'],
    ['get', '/v1/groups'],
    ['get', '/v1/requests'],
    ['post', '/v1/requests'],
    ['get', '/v1/reporting/summary'],
    ['post', '/v1/admin/sync'],
    ['post', '/v1/admin/activity'],
  ] as const)(
    'answers 401 to an unauthenticated %s %s',
    async (method, path) => {
      const h = await setup();
      const res = await request(h.app)
        [method](`/api/looker-core-admin${path}`)
        .set('Authorization', mockCredentials.none.header());
      expect(res.status).toBe(401);
      envelope(res.body);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    },
  );

  it.each([
    ['post', '/v1/requests', 'looker.request.create', grant()],
    ['get', '/v1/requests', 'looker.request.read', undefined],
    [
      'post',
      '/v1/requests/00000000-0000-4000-8000-000000000000/approve',
      'looker.request.approve',
      {},
    ],
    [
      'post',
      '/v1/requests/00000000-0000-4000-8000-000000000000/reject',
      'looker.request.approve',
      { reason: 'No' },
    ],
    [
      'post',
      '/v1/replacements',
      'looker.user.replace',
      {
        groupId: VIEW,
        outgoingUserEmail: 'user-001@example.com',
        incomingUserEmail: 'user-002@example.com',
        reason: 'Team change',
      },
    ],
    ['get', '/v1/reporting/summary', 'looker.reporting.read', undefined],
    ['get', '/v1/reporting/export.csv', 'looker.reporting.read', undefined],
    ['get', '/v1/drift', 'looker.admin.read', undefined],
    ['get', '/v1/audit', 'looker.admin.read', undefined],
    ['post', '/v1/admin/sync', 'looker.admin.manage', undefined],
    ['post', '/v1/admin/activity', 'looker.admin.manage', undefined],
  ] as const)(
    'answers 403 to %s %s without %s',
    async (method, path, permission, body) => {
      const h = await setup({ allowed: ALL.filter(p => p !== permission) });
      const call = request(h.app)
        [method](`/api/looker-core-admin${path}`)
        .set(as('user-001'));
      const res = await (body ? call.send(body) : call);
      expect(res.status).toBe(403);
      envelope(res.body);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(h.permissions.authorize).toHaveBeenCalledWith(
        [{ permission: expect.objectContaining({ name: permission }) }],
        expect.anything(),
      );
    },
  );

  it('creates a grant for the caller, then shows it in /me with the seat', async () => {
    const h = await setup();
    const res = await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      requestType: 'grant',
      targetEmail: 'user-001@example.com',
      requesterEmail: 'user-001@example.com',
      status: 'provisioned',
    });
    const me = await request(h.app)
      .get('/api/looker-core-admin/v1/me')
      .set(as('user-001'));
    expect(me.status).toBe(200);
    expect(me.body.email).toBe('user-001@example.com');
    expect(me.body.seats.map((s: any) => s.groupId)).toEqual([VIEW]);
    expect(me.body.requests.map((r: any) => r.id)).toEqual([res.body.id]);
  });

  it('validates the body with the configured minimum justification, without echoing values', async () => {
    const h = await setup();
    const res = await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant(VIEW, { justification: 'abc', secretish: 'tok-123' }));
    expect(res.status).toBe(400);
    envelope(res.body);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
    expect(res.body.error.details.map((d: any) => d.path).sort()).toEqual([
      '',
      'justification',
    ]);
    expect(JSON.stringify(res.body)).not.toContain('tok-123');
  });

  it('answers 400 to a target outside the suite e-mail format, and creates nothing', async () => {
    const h = await setup();
    const res = await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant(VIEW, { targetEmail: 'jo-@example.com' }));
    expect(res.status).toBe(400);
    envelope(res.body);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
    expect(res.body.error.details.map((d: any) => d.path)).toEqual([
      'targetEmail',
    ]);
    const me = await request(h.app)
      .get('/api/looker-core-admin/v1/me')
      .set(as('user-001'));
    expect(me.body.requests).toEqual([]);
  });

  it('answers 400 to a malformed JSON body, never 500', async () => {
    const h = await setup();
    const res = await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .set('Content-Type', 'application/json')
      .send('{"requestType":');
    expect(res.status).toBe(400);
    envelope(res.body);
  });

  it.each([
    ['UNAUTHENTICATED', 401],
    ['FORBIDDEN', 403],
    ['NOT_FOUND', 404],
    ['UPSTREAM_ERROR', 502],
    ['UPSTREAM_UNAVAILABLE', 503],
  ] as const)(
    'keeps the suite code and status of a gcp-core error (%s, %i)',
    async (code, status) => {
      const h = await setup({
        identityError: new GcpCoreError(code, 'identity refused'),
      });
      const res = await request(h.app)
        .get('/api/looker-core-admin/v1/me')
        .set(as('user-001'));
      expect(res.status).toBe(status);
      envelope(res.body);
      expect(res.body.error.code).toBe(code);
      expect(res.body.error.message).toBe('identity refused');
    },
  );

  it('maps the policy refusals to the envelope (409, 404)', async () => {
    const h = await setup();
    const post = (body: unknown) =>
      request(h.app)
        .post('/api/looker-core-admin/v1/requests')
        .set(as('user-001'))
        .send(body as object);
    await post(grant(DEV));
    const dup = await post(grant(DEV));
    expect([dup.status, dup.body.error.code]).toEqual([
      409,
      'DUPLICATE_REQUEST',
    ]);
    const unknown = await post(grant('env-a:nope@example.com'));
    expect([unknown.status, unknown.body.error.code]).toEqual([
      404,
      'UNKNOWN_GROUP',
    ]);
    const missing = await request(h.app)
      .post(
        '/api/looker-core-admin/v1/requests/00000000-0000-4000-8000-000000000000/approve',
      )
      .set(as('approver'))
      .send({});
    expect([missing.status, missing.body.error.code]).toEqual([
      404,
      'NOT_FOUND',
    ]);
  });

  it('lets an approver approve and reject, and never the requester', async () => {
    const h = await setup();
    const a = await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant(DEV));
    const b = await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-002'))
      .send(grant(DEV));
    expect(a.body.status).toBe('pending_approval');
    const self = await request(h.app)
      .post(`/api/looker-core-admin/v1/requests/${a.body.id}/approve`)
      .set(as('user-001'))
      .send({});
    expect([self.status, self.body.error.code]).toEqual([
      403,
      'NOT_AN_APPROVER',
    ]);
    const ok = await request(h.app)
      .post(`/api/looker-core-admin/v1/requests/${a.body.id}/approve`)
      .set(as('approver'))
      .send({ comment: 'ok' });
    expect([ok.status, ok.body.status, ok.body.decidedBy]).toEqual([
      200,
      'provisioned',
      'approver@example.com',
    ]);
    const noReason = await request(h.app)
      .post(`/api/looker-core-admin/v1/requests/${b.body.id}/reject`)
      .set(as('approver'))
      .send({});
    expect(noReason.status).toBe(400);
    const rejected = await request(h.app)
      .post(`/api/looker-core-admin/v1/requests/${b.body.id}/reject`)
      .set(as('approver'))
      .send({ reason: 'No budget' });
    expect([
      rejected.status,
      rejected.body.status,
      rejected.body.reason,
    ]).toEqual([200, 'rejected', 'No budget']);
  });

  it('scopes GET /requests: mine by default, managed groups, all only for admins', async () => {
    const h = await setup();
    for (const u of ['user-001', 'user-002']) {
      await request(h.app)
        .post('/api/looker-core-admin/v1/requests')
        .set(as(u))
        .send(grant(DEV));
    }
    const ids = async (user: string, query = '') =>
      (
        await request(h.app)
          .get(`/api/looker-core-admin/v1/requests${query}`)
          .set(as(user))
      ).body.items?.map((r: any) => r.targetEmail);
    // A request in a group managed by someone else.
    await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-003'))
      .send(grant('env-a:looker-gamma-viewers@example.com'));
    expect(await ids('user-001')).toEqual(['user-001@example.com']);
    expect(await ids('other-manager', '?scope=managed')).toEqual([
      'user-003@example.com',
    ]);
    expect(await ids('manager', '?scope=managed')).toEqual([
      'user-001@example.com',
      'user-002@example.com',
    ]);
    expect(
      await ids('approver', '?scope=managed&status=pending_approval'),
    ).toHaveLength(2);
    expect(await ids('user-009', '?scope=all')).toHaveLength(3);
    // Every status is a filter, `failed` included (a 400 would leave no items).
    expect(await ids('user-009', '?scope=all&status=failed')).toEqual([]);
    const bad = await request(h.app)
      .get('/api/looker-core-admin/v1/requests?scope=everything')
      .set(as('user-001'));
    expect(bad.status).toBe(400);

    const noAdmin = await setup({
      allowed: ALL.filter(p => p !== 'looker.admin.read'),
    });
    const res = await request(noAdmin.app)
      .get('/api/looker-core-admin/v1/requests?scope=all')
      .set(as('user-001'));
    expect(res.status).toBe(403);
  });

  it('filters GET /requests by the environment of the group, in every scope', async () => {
    const h = await setup({ secondEnv: true });
    const BETA = 'env-b:looker-beta-viewers@example.com';
    for (const [u, g] of [
      ['user-001', DEV],
      ['user-001', BETA],
      ['user-002', BETA],
    ]) {
      const res = await request(h.app)
        .post('/api/looker-core-admin/v1/requests')
        .set(as(u))
        .send(grant(g));
      expect(res.status).toBe(201);
    }
    const found = async (user: string, query: string) => {
      const res = await request(h.app)
        .get(`/api/looker-core-admin/v1/requests?${query}`)
        .set(as(user));
      expect(res.status).toBe(200);
      return res.body.items
        .map((r: any) => `${r.targetEmail.split('@')[0]} ${r.groupId}`)
        .sort();
    };
    expect(await found('user-001', 'env=env-b')).toEqual([`user-001 ${BETA}`]);
    expect(await found('user-001', 'env=env-a')).toEqual([`user-001 ${DEV}`]);
    expect(await found('manager', 'scope=managed&env=env-b')).toEqual([
      `user-001 ${BETA}`,
      `user-002 ${BETA}`,
    ]);
    expect(await found('user-009', 'scope=all&env=env-a')).toEqual([
      `user-001 ${DEV}`,
    ]);
    expect(
      await found('user-009', 'scope=all&env=env-b&status=rejected'),
    ).toEqual([]);
    expect(await found('user-009', 'scope=all&env=env-unknown')).toEqual([]);
  });

  it('keeps the admin permission on scope=all with an environment', async () => {
    const h = await setup({
      allowed: ALL.filter(p => p !== 'looker.admin.read'),
    });
    const res = await request(h.app)
      .get('/api/looker-core-admin/v1/requests?scope=all&env=env-a')
      .set(as('user-009'));
    expect(res.status).toBe(403);
  });

  it('breaks the reporting summary down by environment', async () => {
    const h = await setup({ secondEnv: true });
    for (const g of [VIEW, 'env-b:looker-beta-viewers@example.com']) {
      await request(h.app)
        .post('/api/looker-core-admin/v1/requests')
        .set(as('user-001'))
        .send(grant(g));
    }
    const res = await request(h.app)
      .get('/api/looker-core-admin/v1/reporting/summary')
      .set(as('user-001'));
    expect(res.status).toBe(200);
    expect(
      res.body.byEnvironment.map((r: any) => [r.key, r.seats, r.monthlyCost]),
    ).toEqual([
      ['env-a', 1, 30],
      ['env-b', 1, 30],
    ]);
  });

  it('lifts the approver check only for looker.admin.manage', async () => {
    const h = await setup({
      allowed: ALL.filter(p => p !== 'looker.admin.manage'),
    });
    const r = await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant(DEV));
    // Developer tier: the manager is not an approver, and holds no admin permission here.
    const res = await request(h.app)
      .post(`/api/looker-core-admin/v1/requests/${r.body.id}/approve`)
      .set(as('manager'))
      .send({});
    expect([res.status, res.body.error?.code]).toEqual([
      403,
      'NOT_AN_APPROVER',
    ]);
  });

  it('describes every route it serves in openapi.json, and no other', async () => {
    const { router } = await setup();
    const served = router.stack
      .filter((l: any) => l.route)
      .flatMap((l: any) =>
        Object.keys(l.route.methods).map(
          m => `${m} ${l.route.path.replace(/:(\w+)/g, '{$1}')}`,
        ),
      );
    const described = JSON.parse(
      readFileSync(resolve(__dirname, '../../openapi.json'), 'utf8'),
    );
    expect(
      Object.entries(described.paths)
        .flatMap(([path, methods]) =>
          Object.keys(methods as object).map(m => `${m} ${path}`),
        )
        .sort(),
    ).toEqual(served.sort());
  });

  it('reserves POST /requests/{id}/cancel to looker.admin.manage', async () => {
    const { app } = await setup({
      allowed: ALL.filter(p => p !== 'looker.admin.manage'),
    });
    const res = await request(app)
      .post(
        '/api/looker-core-admin/v1/requests/00000000-0000-4000-8000-000000000000/cancel',
      )
      .set(as('manager'))
      .send({ reason: 'No' });
    expect([res.status, res.body.error.code]).toEqual([403, 'FORBIDDEN']);
  });

  describe('the reason of a request closed by the system', () => {
    const reasons = [
      'TARGET_INACTIVE',
      'TARGET_UNCONFIRMED',
      'TARGET_REFUSED',
      'INCOMING_INACTIVE',
      'ALREADY_MEMBER',
      'NOT_A_MEMBER',
      'SUPERSEDED',
      // A code added later, unknown to the router.
      'SOMETHING_NEW',
    ];
    async function closed(allowed?: string[]) {
      const h = await setup({ allowed });
      for (const reason of [...reasons, 'GROUP_INACTIVE', 'Not this time']) {
        await h.store.insertRequest({
          requestType: 'grant',
          requesterEmail: 'user-001@example.com',
          targetEmail: 'user-002@example.com',
          groupId: VIEW,
          status: 'rejected',
          decisionReason: reason,
          createdAt: new Date().toISOString(),
        });
      }
      const read = async (user: string, path: string) => {
        const res = await request(h.app)
          .get(`/api/looker-core-admin${path}`)
          .set(as(user));
        const items = res.body.items ?? res.body.requests;
        return items
          .map((r: any) => {
            expect(r.decisionReason).toBe(r.reason);
            return r.reason;
          })
          .sort();
      };
      return { ...h, read };
    }
    const all = [...reasons, 'GROUP_INACTIVE', 'Not this time'].sort();
    const neutral = [
      ...reasons.map(() => 'CLOSED_BY_SYSTEM'),
      'GROUP_INACTIVE',
      'Not this time',
    ].sort();
    const notAdmin = ALL.filter(p => !p.startsWith('looker.admin'));

    it.each([['/v1/me'], ['/v1/requests']])(
      'is neutral on %s for a requester without a role on the request',
      async path => {
        const h = await closed(notAdmin);
        expect(await h.read('user-001', path)).toEqual(neutral);
      },
    );

    it.each([
      ['the account itself', 'user-002', '/v1/me'],
      ['the group manager', 'manager', '/v1/requests?scope=managed'],
      ['an approver', 'approver', '/v1/requests?scope=managed'],
    ])('is given to %s', async (_who, user, path) => {
      const h = await closed(notAdmin);
      expect(await h.read(user, path)).toEqual(all);
    });

    it.each([['looker.admin.read'], ['looker.admin.manage']])(
      'is given to a holder of %s',
      async permission => {
        const h = await closed([...notAdmin, permission]);
        expect(await h.read('user-001', '/v1/requests')).toEqual(all);
      },
    );
  });

  it('answers 409 to the approver and keeps the request pending for an account that cannot hold a seat', async () => {
    const { app, store } = await setup({
      inactive: ['user-002@example.com'],
      allowed: ALL.filter(p => p !== 'looker.admin.manage'),
    });
    const filed = await request(app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant(DEV, { targetEmail: 'user-002@example.com' }));
    const res = await request(app)
      .post(`/api/looker-core-admin/v1/requests/${filed.body.id}/approve`)
      .set(as('approver'))
      .send({});
    expect([res.status, res.body.error?.code]).toEqual([
      409,
      'TARGET_INACTIVE',
    ]);
    expect((await store.getRequest(filed.body.id))!.status).toBe(
      'pending_approval',
    );
  });

  it('shows an administrator a removal that keeps failing', async () => {
    const { app, groups } = await setup();
    const call = (user: string) => (path: string) =>
      request(app).get(`/api/looker-core-admin${path}`).set(as(user));
    await request(app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant());
    jest
      .spyOn(groups, 'removeMember')
      .mockRejectedValue(new Error('upstream down'));
    await request(app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant(VIEW, { requestType: 'revoke' }));
    const admin = call('manager');
    const open = await admin('/v1/requests?scope=all&status=approved');
    expect(open.body.items.map((r: any) => r.requestType)).toEqual(['revoke']);
    const writes = await admin('/v1/audit?action=looker.membership.remove');
    expect(writes.body.items[0].details.outcome).toBe('failed');
  });

  it('gives everybody a comment on a request that was not closed, whatever it looks like', async () => {
    const { app, store } = await setup({
      allowed: ALL.filter(p => !p.startsWith('looker.admin')),
    });
    for (const status of ['provisioned', 'queued', 'approved'] as const) {
      await store.insertRequest({
        requestType: 'grant',
        requesterEmail: 'user-001@example.com',
        targetEmail: 'user-002@example.com',
        groupId: VIEW,
        status,
        decisionReason: 'OK',
        createdAt: new Date().toISOString(),
      });
    }
    const res = await request(app)
      .get('/api/looker-core-admin/v1/me')
      .set(as('user-001'));
    expect(res.body.requests.map((r: any) => r.reason)).toEqual([
      'OK',
      'OK',
      'OK',
    ]);
  });

  it('filters the audit log by a job as actor', async () => {
    const { app, store } = await setup();
    for (const actor of ['system:looker-sync', 'user-001@example.com']) {
      await store.appendAudit({
        actor,
        action: 'looker.request.revoke',
        target: 'user-002@example.com',
        dryRun: false,
      });
    }
    const audit = (actor: string) =>
      request(app)
        .get('/api/looker-core-admin/v1/audit')
        .query({ actor })
        .set(as('manager'));
    const res = await audit('system:looker-sync');
    expect([res.status, res.body.total, res.body.items?.[0].actor]).toEqual([
      200,
      1,
      'system:looker-sync',
    ]);
    expect((await audit('system:')).status).toBe(400);
  });

  it('previews and withdraws with looker.request.create only', async () => {
    const none = await setup({ allowed: [] });
    const call = (app: typeof none.app, path: string, body: object) =>
      request(app)
        .post(`/api/looker-core-admin${path}`)
        .set(as('user-001'))
        .send(body);
    const id = '00000000-0000-4000-8000-000000000000';
    expect(
      (await call(none.app, '/v1/requests/preview', { groupId: DEV })).status,
    ).toBe(403);
    expect(
      (await call(none.app, `/v1/requests/${id}/withdraw`, {})).status,
    ).toBe(403);
    const { app } = await setup({ allowed: ['looker.request.create'] });
    const preview = await call(app, '/v1/requests/preview', { groupId: DEV });
    expect([preview.status, preview.body]).toEqual([
      200,
      { outcome: 'pending_approval' },
    ]);
    const filed = await call(app, '/v1/requests', grant(DEV));
    const gone = await call(app, `/v1/requests/${filed.body.id}/withdraw`, {});
    expect([gone.status, gone.body.status, gone.body.reason]).toEqual([
      200,
      'withdrawn',
      null,
    ]);
    const listed = await request(app)
      .get('/api/looker-core-admin/v1/me')
      .set(as('user-001'));
    expect(listed.body.requests.map((r: any) => r.status)).toEqual([
      'withdrawn',
    ]);
  });

  it('serves the approvals only with looker.request.approve', async () => {
    const get = async (allowed: string[], user: string) => {
      const { app } = await setup({ allowed });
      await request(app)
        .post('/api/looker-core-admin/v1/requests')
        .set(as('user-001'))
        .send(grant(DEV));
      return request(app)
        .get('/api/looker-core-admin/v1/approvals')
        .set(as(user));
    };
    expect((await get(['looker.request.create'], 'approver')).status).toBe(403);
    const res = await get(
      ['looker.request.create', 'looker.request.approve'],
      'approver',
    );
    expect(res.body.items.map((i: any) => i.request.targetEmail)).toEqual([
      'user-001@example.com',
    ]);
    expect(res.body.items[0].seats).toEqual({ used: 0, tierUsed: 0 });
  });

  it('searches the audit log with the addresses in the body, for looker.admin.read only', async () => {
    const search = async (allowed: string[]) => {
      const { app, store } = await setup({ allowed });
      await store.appendAudit({
        actor: 'user-001@example.com',
        action: 'looker.request.create',
        target: 'user-002@example.com',
        dryRun: false,
      });
      return request(app)
        .post('/api/looker-core-admin/v1/audit/search')
        .set(as('manager'))
        .send({ target: 'User-002@example.com', limit: 10 });
    };
    expect((await search(['looker.request.read'])).status).toBe(403);
    const res = await search(['looker.admin.read']);
    expect([res.status, res.body.total]).toEqual([200, 1]);
  });

  describe('the seats of a team', () => {
    async function team(user: string, allowed: string[], body: object) {
      const { app, store } = await setup({ allowed });
      await store.insertMembership({
        userEmail: 'user-002@example.com',
        groupId: VIEW,
        source: 'portal',
        provisionedAt: '2026-01-10T00:00:00.000Z',
        status: 'active',
      });
      return request(app)
        .post('/api/looker-core-admin/v1/team-seats')
        .set(as(user))
        .send(body);
    }
    const asked = { domain: 'domain-alpha' };

    it('shows the manager the seats, the members and what may be replaced', async () => {
      const res = await team('manager', ['looker.user.replace'], asked);
      expect(res.status).toBe(200);
      const view = res.body.groups.find((g: any) => g.id === VIEW);
      expect(view).toMatchObject({
        seats: 1,
        seatCap: 5,
        monthlyCost: 30,
        canReplace: true,
        members: [{ userEmail: 'user-002@example.com' }],
      });
      expect(res.body.hidden).toBe(0);
    });

    it('gives a reporting reader the figures without any member address', async () => {
      const res = await team('user-001', ['looker.reporting.read'], asked);
      const view = res.body.groups.find((g: any) => g.id === VIEW);
      expect([view.seats, view.canReplace, view.members]).toEqual([
        1,
        false,
        undefined,
      ]);
    });

    it('shows nothing to anybody else, and says how many groups are hidden', async () => {
      const res = await team('user-001', ['looker.user.replace'], asked);
      expect([res.body.groups, res.body.hidden]).toEqual([[], 2]);
    });

    it('gives members to who reads or manages the administration, replacement to who may', async () => {
      const views = async (user: string, allowed: string[]) => {
        const res = await team(user, allowed, asked);
        const view = res.body.groups.find((g: any) => g.id === VIEW);
        return view && [!!view.members, view.canReplace];
      };
      await expect(views('user-001', ['looker.admin.read'])).resolves.toEqual([
        true,
        false,
      ]);
      await expect(
        views('user-001', ['looker.admin.manage', 'looker.user.replace']),
      ).resolves.toEqual([true, true]);
      await expect(views('user-001', ['looker.admin.manage'])).resolves.toEqual(
        [true, false],
      );
      await expect(views('manager', [])).resolves.toEqual([true, false]);
      await expect(
        views('user-001', ['looker.reporting.read', 'looker.user.replace']),
      ).resolves.toEqual([false, false]);
    });

    it('rounds money like the report, and never counts an activity that was not read', async () => {
      const { app, store } = await setup({
        allowed: [],
        viewerUnitCost: 120.1,
      });
      for (const n of [2, 3, 4]) {
        await store.insertMembership({
          userEmail: `user-00${n}@example.com`,
          groupId: VIEW,
          source: 'portal',
          provisionedAt: '2026-01-10T00:00:00.000Z',
          status: 'active',
        });
      }
      const res = await request(app)
        .post('/api/looker-core-admin/v1/team-seats')
        .set(as('manager'))
        .send(asked);
      const view = res.body.groups.find((g: any) => g.id === VIEW);
      expect(view).toMatchObject({
        seats: 3,
        monthlyCost: 360.3,
        idleOver30: 0,
        activityNotRead: 3,
      });
      expect(view.members[0]).toMatchObject({ activity: 'not_read' });
    });

    it('gives a group without a seat a cost of 0 when its tier is priced, and none otherwise', async () => {
      const res = await team('manager', [], asked);
      const byTier = (tier: string) =>
        res.body.groups.find((g: any) => g.roleTier === tier && g.seats === 0);
      expect(byTier('developer').monthlyCost).toBeNull();
      const { app } = await setup({ allowed: [] });
      const empty = await request(app)
        .post('/api/looker-core-admin/v1/team-seats')
        .set(as('manager'))
        .send(asked);
      expect(
        empty.body.groups.find((g: any) => g.id === VIEW).monthlyCost,
      ).toBe(0);
    });

    it('selects by group address or catalog entity, in the body', async () => {
      const byGroup = await team('manager', [], {
        groupEmails: ['Looker-Alpha-Viewers@example.com'],
      });
      expect(byGroup.body.groups.map((g: any) => g.id)).toEqual([VIEW]);
      const none = await team('manager', [], {
        entityRef: 'group:default/nobody',
      });
      expect(none.body.groups).toEqual([]);
      const byEntity = await team('manager', [], {
        entityRef: 'group:default/alpha-viewers',
      });
      expect(byEntity.body.groups.map((g: any) => g.id)).toEqual([VIEW]);
      expect((await team('manager', [], {})).status).toBe(400);
    });
  });

  it('gives the screens their context: environments, tiers, permissions, never an address', async () => {
    const { app } = await setup({
      allowed: ['looker.request.create', 'looker.request.read'],
    });
    const get = (user: string) =>
      request(app).get('/api/looker-core-admin/v1/context').set(as(user));
    const res = await get('user-001');
    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual({
      request: true,
      readRequests: true,
      approve: false,
      replace: false,
      report: false,
      readAdmin: false,
      manage: false,
    });
    expect(res.body.environments).toEqual([
      {
        id: 'env-a',
        name: 'env-a',
        url: 'https://looker-a.example.test',
        shadowMode: false,
      },
    ]);
    expect(res.body.tiers.map((t: any) => [t.id, t.requiresApproval])).toEqual([
      ['viewer', false],
      ['developer', true],
    ]);
    expect(res.body.decides).toBe(false);
    expect((await get('manager')).body.decides).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('@');
  });

  it('says shadow mode when either switch refuses the writes', async () => {
    const context = async (writesRefused: boolean) => {
      const { app } = await setup({ writesRefused });
      const { body } = await request(app)
        .get('/api/looker-core-admin/v1/context')
        .set(as('user-001'));
      return [body.shadowMode, body.environments[0].shadowMode];
    };
    expect(await context(false)).toEqual([false, false]);
    expect(await context(true)).toEqual([true, true]);
  });

  it('says which environment is in shadow mode by its own setting', async () => {
    const { app } = await setup({ shadowedEnv: true });
    const { body } = await request(app)
      .get('/api/looker-core-admin/v1/context')
      .set(as('user-001'));
    expect([body.shadowMode, body.environments[0].shadowMode]).toEqual([
      false,
      true,
    ]);
  });

  it('says for each tier whether a group manager decides', async () => {
    const managers = async (notTheManagers: boolean) => {
      const { app } = await setup({ notTheManagers });
      const { body } = await request(app)
        .get('/api/looker-core-admin/v1/context')
        .set(as('user-001'));
      return body.tiers.find((t: any) => t.id === 'viewer').managerApproves;
    };
    expect(await managers(false)).toBe(true);
    expect(await managers(true)).toBe(false);
  });

  it('knows who decides: a default approver or the manager of an active group', async () => {
    const { app, store } = await setup();
    const decides = async (user: string) =>
      (
        await request(app)
          .get('/api/looker-core-admin/v1/context')
          .set(as(user))
      ).body.decides;
    expect(await decides('approver')).toBe(true);
    expect(await decides('other-manager')).toBe(true);
    expect(await decides('user-001')).toBe(false);
    await store.syncManagedGroups([]);
    expect(await decides('other-manager')).toBe(false);
  });

  it('keeps the internal fields of a request out of the answers', async () => {
    const { app, store } = await setup();
    const at = new Date().toISOString();
    await store.insertRequest({
      requestType: 'revoke',
      requesterEmail: 'user-001@example.com',
      targetEmail: 'user-001@example.com',
      groupId: VIEW,
      status: 'approved',
      createdAt: at,
      confirmedAt: at,
      addAttemptedAt: at,
      wasMember: true,
      undoes: '00000000-0000-4000-8000-000000000000',
    });
    const res = await request(app)
      .get('/api/looker-core-admin/v1/me')
      .set(as('user-001'));
    expect(res.body.requests).toHaveLength(1);
    const served = Object.keys(res.body.requests[0]);
    expect(served).not.toContain('confirmedAt');
    expect(served).not.toContain('addAttemptedAt');
    expect(served).not.toContain('wasMember');
    expect(served).not.toContain('undoes');
  });

  it('answers, on every route, what openapi.json describes, system-made rows included', async () => {
    const h = await setup();
    const seen = new Set<string>();
    async function call(
      method: 'get' | 'post',
      path: string,
      o: { as?: string; body?: object; url?: string; app?: typeof h.app } = {},
    ) {
      const url = o.url ?? path;
      const req = request(o.app ?? h.app)
        [method](`/api/looker-core-admin${url}`)
        .set(as(o.as ?? 'user-001'));
      const res = await (o.body ? req.send(o.body) : req);
      const documented = openapi.paths[path][method].responses;
      const response = documented[res.status] ?? documented.default;
      const { content } = response.$ref
        ? openapi.components.responses.Error
        : response;
      const [type, described] = Object.entries<any>(content)[0];
      const problems =
        type === 'application/json'
          ? violations(described.schema, res.body)
          : [res.headers['content-type']].filter(
              served => !served.startsWith(type),
            );
      expect([url, res.status, ...problems]).toEqual([url, res.status]);
      if (res.status < 300) seen.add(`${method} ${path}`);
      return res.body;
    }
    const file = (user: string, extra = {}, group = VIEW) =>
      call('post', '/v1/requests', { as: user, body: grant(group, extra) });
    const act = (verb: string, id: string, body: object, user = 'approver') =>
      call('post', `/v1/requests/{id}/${verb}`, {
        as: user,
        url: `/v1/requests/${id}/${verb}`,
        body,
      });

    await file('user-001');
    await act('approve', (await file('user-002', {}, DEV)).id, {});
    await act('reject', (await file('user-003', {}, DEV)).id, {
      reason: 'Not now',
    });
    // A replacement whose add fails once: the sync job files the removal, as `system:looker-sync`.
    jest
      .spyOn(h.groups, 'addMember')
      .mockRejectedValueOnce(new Error('upstream down'));
    await call('post', '/v1/replacements', {
      as: 'manager',
      body: {
        groupId: VIEW,
        outgoingUserEmail: 'user-001@example.com',
        incomingUserEmail: 'user-004@example.com',
        reason: 'Team change',
      },
    });
    jest
      .spyOn(h.groups, 'removeMember')
      .mockRejectedValueOnce(new Error('upstream down'));
    const { jobRunId } = await call('post', '/v1/admin/sync', {
      as: 'manager',
    });
    for (let i = 0; i < 100; i++) {
      if ((await h.store.getJobRun(jobRunId))!.outcome !== 'running') break;
      await new Promise(r => setTimeout(r, 50));
    }
    jest
      .spyOn(h.groups, 'addMember')
      .mockRejectedValueOnce(new Error('upstream down'));
    await act('cancel', (await file('user-005')).id, { reason: 'Stop' });
    await h.store.applyFindingsPlan(
      'env-a',
      {
        toOpen: [
          {
            key: 'env-a|unmanaged_looker_user|user-009@example.com',
            env: 'env-a',
            type: 'unmanaged_looker_user',
            subjectEmail: 'user-009@example.com',
            details: {},
          },
        ],
        toRefresh: [],
        toResolve: [],
      },
      new Date().toISOString(),
    );

    const mine = await call('get', '/v1/me');
    const all = await call('get', '/v1/requests', {
      url: '/v1/requests?scope=all',
    });
    expect(all.items.map((r: any) => r.requesterEmail)).toContain(
      'system:looker-sync',
    );
    expect(mine.requests.length).toBeGreaterThan(0);
    await file('user-007', {}, DEV);
    await call('get', '/v1/approvals', { as: 'approver' });
    await call('post', '/v1/audit/search', { as: 'manager', body: {} });
    await call('post', '/v1/team-seats', {
      as: 'manager',
      body: { domain: 'domain-alpha' },
    });
    await call('get', '/v1/context');
    await call('post', '/v1/requests/preview', { body: { groupId: DEV } });
    await act('withdraw', (await file('user-006', {}, DEV)).id, {}, 'user-006');
    await call('get', '/v1/admin/jobs', { as: 'manager' });
    await call('get', '/v1/admin/jobs/{id}', {
      as: 'manager',
      url: `/v1/admin/jobs/${jobRunId}`,
    });
    await call('post', '/v1/admin/activity', { as: 'manager' });
    await call('get', '/v1/health');
    await call('get', '/v1/groups');
    await call('get', '/v1/reporting/summary');
    await call('get', '/v1/reporting/export.csv');
    await call('get', '/v1/drift');
    await call('get', '/v1/audit');
    await call('get', '/v1/health', {
      app: (await setup({ health: 'degraded' })).app,
    });
    await call('post', '/v1/requests', { body: {} });
    await h.groups.addMember(
      'looker-alpha-developers@example.com',
      'user-008@example.com',
    );
    await h.groups.addMember(
      'looker-alpha-developers@example.com',
      'partner@partner.test',
    );
    await call('get', '/v1/admin/adoption');
    await call('post', '/v1/admin/adoption', {
      body: { digest: '0'.repeat(64) },
    });
    await call('post', '/v1/admin/adoption/prepare', { body: {} });
    let read: any;
    for (let i = 0; i < 200 && read?.state !== 'prepared'; i += 1) {
      await new Promise(r => setTimeout(r, 50));
      read = await call('get', '/v1/admin/adoption');
    }
    await call('post', '/v1/admin/adoption', {
      body: { digest: read.preview.digest },
    });
    await call('post', '/v1/admin/adoption/undo', { body: {} });

    expect([...seen].sort()).toEqual(
      Object.entries(openapi.paths)
        .flatMap(([path, methods]) =>
          Object.keys(methods as object).map(m => `${m} ${path}`),
        )
        .sort(),
    );
  });

  it('replaces a user through POST /replacements', async () => {
    const h = await setup();
    await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant());
    const res = await request(h.app)
      .post('/api/looker-core-admin/v1/replacements')
      .set(as('manager'))
      .send({
        groupId: VIEW,
        outgoingUserEmail: 'user-001@example.com',
        incomingUserEmail: 'user-002@example.com',
        reason: 'Team change',
      });
    expect([res.status, res.body.status]).toEqual([201, 'provisioned']);
    expect(h.groups.state.get('looker-alpha-viewers@example.com')).toEqual(
      new Set(['user-002@example.com']),
    );
  });

  it('lists active groups with filters', async () => {
    const h = await setup();
    const res = await request(h.app)
      .get('/api/looker-core-admin/v1/groups?env=env-a&domain=domain-alpha')
      .set(as('user-001'));
    expect(res.status).toBe(200);
    expect(res.body.items.map((g: any) => g.id)).toEqual([DEV, VIEW]);
    const bad = await request(h.app)
      .get('/api/looker-core-admin/v1/groups?unknown=1')
      .set(as('user-001'));
    expect(bad.status).toBe(400);
  });

  it('summarises seats and exports a formula-safe CSV with the chosen delimiter', async () => {
    const h = await setup();
    await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant());
    const summary = await request(h.app)
      .get('/api/looker-core-admin/v1/reporting/summary')
      .set(as('user-001'));
    expect(summary.status).toBe(200);
    expect(summary.body.totals).toMatchObject({ seats: 1, monthlyCost: 30 });

    const csv = await request(h.app)
      .get('/api/looker-core-admin/v1/reporting/export.csv?delimiter=;')
      .set(as('user-001'));
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/^text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/attachment/);
    const [header, row] = csv.text.trim().split('\r\n');
    expect(header.split(';')).toContain('userEmail');
    // The cost centre "=cmd|calc" is neutralised.
    expect(row).toContain("'=cmd|calc");
    expect(row.split(';')).toContain('user-001@example.com');

    const bad = await request(h.app)
      .get('/api/looker-core-admin/v1/reporting/export.csv?delimiter=|')
      .set(as('user-001'));
    expect(bad.status).toBe(400);
  });

  describe('how old a figure is (#20)', () => {
    const DAY = 86_400_000;
    const ago = (days: number) =>
      new Date(Date.now() - days * DAY).toISOString();

    /** A seat idle 70 days, last read `read` days ago; `undefined`: never read. */
    async function seated(read?: number, provisioned = 100) {
      const h = await setup();
      await h.store.insertMembership({
        userEmail: 'user-001@example.com',
        groupId: VIEW,
        source: 'portal',
        provisionedAt: ago(provisioned),
        status: 'active',
        idleDays: 70,
        queries30d: 3,
        ...(read === undefined ? {} : { activityReadAt: ago(read) }),
      });
      const get = async (path: string) =>
        request(h.app)
          .get(`/api/looker-core-admin/v1${path}`)
          .set(as('user-001'));
      const csv = async () => {
        const [header, row] = (
          await get('/reporting/export.csv?delimiter=;')
        ).text
          .trim()
          .split('\r\n')
          .map(l => l.split(';').map(v => v.replace(/^"(.*)"$/, '$1')));
        return Object.fromEntries(header.map((k, i) => [k, row[i]]));
      };
      return { h, get, csv };
    }

    it('reads as current within the limit', async () => {
      const { get, csv } = await seated(1);
      expect((await get('/me')).body.seats[0]).toMatchObject({
        activity: 'read',
        activityLabel: 'read',
        idleDays: 70,
        queries30d: 3,
      });
      const totals = (await get('/reporting/summary')).body.totals;
      expect(totals).toMatchObject({
        idleOver60: 1,
        activityOld: 0,
        activityNotRead: 0,
      });
      expect(totals.oldestReadAt.slice(0, 10)).toBe(ago(1).slice(0, 10));
      expect(await csv()).toMatchObject({ activity: 'read', idleDays: '70' });
    });

    it('past the limit is old, and idle stops being counted as current', async () => {
      const { get, csv } = await seated(45);
      const label = `old, last read on ${ago(45).slice(0, 10)}`;
      const seat = (await get('/me')).body.seats[0];
      expect(seat).toMatchObject({ activity: 'old', activityLabel: label });
      expect(seat.idleDays).toBeUndefined();
      expect(seat.queries30d).toBeUndefined();
      expect((await get('/reporting/summary')).body.totals).toMatchObject({
        idleOver30: 0,
        idleOver60: 0,
        activityOld: 1,
      });
      expect(await csv()).toMatchObject({
        activity: label,
        idleDays: '',
      });
    });

    it('never read: no idle days, although the column holds some', async () => {
      const { get, csv } = await seated(undefined);
      expect((await get('/me')).body.seats[0]).toMatchObject({
        activity: 'not_read',
        activityLabel: 'not read',
      });
      expect(await csv()).toMatchObject({
        activity: 'not read',
        idleDays: '',
        lastQueryAt: '',
      });
    });

    it('says a last query older than the history, when nothing is known of it', async () => {
      expect((await (await seated(1)).csv()).lastQueryAt).toBe(
        'older than the history',
      );
      expect((await (await seated(1, 30)).csv()).lastQueryAt).toBe('');
    });

    it('counts the members without a seat beside the seats, with what they would cost', async () => {
      const { h, get } = await seated(1);
      await h.store.recordSightings(
        VIEW,
        ['user-001@example.com', 'user-002@example.com'],
        ago(1),
      );
      await h.store.recordSightings(DEV, ['user-003@example.com'], ago(2));
      const body = (await get('/reporting/summary')).body;
      expect(body.totals.seats).toBe(1);
      expect(body.unseatedMembers).toMatchObject({
        count: 2,
        monthlyCost: 30,
        annualCost: 360,
        unpriced: 1,
      });
      expect(body.unseatedMembers.readAt.slice(0, 10)).toBe(
        ago(2).slice(0, 10),
      );
    });
  });

  it('pages the audit log and filters it by group', async () => {
    const h = await setup();
    await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant());
    const page = await request(h.app)
      .get(
        `/api/looker-core-admin/v1/audit?groupId=${encodeURIComponent(
          VIEW,
        )}&limit=2`,
      )
      .set(as('user-001'));
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(2);
    expect(page.body.total).toBeGreaterThan(2);
    const other = await request(h.app)
      .get(`/api/looker-core-admin/v1/audit?groupId=${encodeURIComponent(DEV)}`)
      .set(as('user-001'));
    expect([other.body.items, other.body.total]).toEqual([[], 0]);
  });

  it('lists open drift findings', async () => {
    const h = await setup();
    await h.store.applyFindingsPlan(
      'env-a',
      {
        toOpen: [
          {
            key: 'k1',
            env: 'env-a',
            type: 'unmanaged_looker_user',
            subjectEmail: 'user-007@example.com',
            details: {},
          },
        ],
        toRefresh: [],
        toResolve: [],
      },
      new Date().toISOString(),
    );
    const res = await request(h.app)
      .get('/api/looker-core-admin/v1/drift')
      .set(as('user-001'));
    expect(res.status).toBe(200);
    expect(res.body.items.map((f: any) => f.subjectEmail)).toEqual([
      'user-007@example.com',
    ]);
  });

  it('starts the sync run on demand and returns its job run id', async () => {
    const h = await setup();
    const res = await request(h.app)
      .post('/api/looker-core-admin/v1/admin/sync')
      .set(as('admin'));
    expect(res.status).toBe(202);
    expect(typeof res.body.jobRunId).toBe('string');
    let run = await h.store.getJobRun(res.body.jobRunId);
    for (let i = 0; i < 50 && run?.outcome === 'running'; i++) {
      await new Promise(r => setTimeout(r, 50));
      run = await h.store.getJobRun(res.body.jobRunId);
    }
    expect(run).toMatchObject({
      job: 'looker-sync',
      trigger: 'manual',
      actor: 'admin@example.com',
      outcome: 'succeeded',
    });
  });

  it.each([
    ['/v1/requests', grant()],
    ['/v1/requests/00000000-0000-4000-8000-000000000000/approve', {}],
    [
      '/v1/requests/00000000-0000-4000-8000-000000000000/reject',
      { reason: 'No' },
    ],
    [
      '/v1/replacements',
      {
        groupId: VIEW,
        outgoingUserEmail: 'user-001@example.com',
        incomingUserEmail: 'user-002@example.com',
        reason: 'Team change',
      },
    ],
    ['/v1/admin/sync', undefined],
  ] as const)(
    'refuses POST %s while the database is degraded',
    async (path, body) => {
      const h = await setup({ health: 'degraded' });
      const call = request(h.app)
        .post(`/api/looker-core-admin${path}`)
        .set(as('user-001'));
      const res = await (body ? call.send(body) : call);
      expect(res.status).toBe(503);
      envelope(res.body);
      expect(res.body.error.code).toBe('UPSTREAM_UNAVAILABLE');
    },
  );

  it('says which caps are below the seats held, and tells who waits behind one', async () => {
    const h = await setup();
    const seat = (user: string) =>
      h.store.insertMembership({
        userEmail: `${user}@example.com`,
        groupId: VIEW,
        source: 'portal',
        provisionedAt: new Date().toISOString(),
        status: 'active',
      });
    for (let n = 1; n <= 6; n += 1) await seat(`holder-${n}`);
    const asked = await request(h.app)
      .post('/api/looker-core-admin/v1/requests')
      .set(as('user-001'))
      .send(grant());
    expect(asked.body.status).toBe('queued');
    const summary = await request(h.app)
      .get('/api/looker-core-admin/v1/reporting/summary')
      .set(as('user-009'));
    expect(summary.body.overCap).toEqual([
      { scope: 'group', id: VIEW, held: 6, cap: 5 },
    ]);
    const me = await request(h.app)
      .get('/api/looker-core-admin/v1/me')
      .set(as('user-001'));
    expect(me.body.requests[0].capBelowHeld).toBe(true);
  });
});
