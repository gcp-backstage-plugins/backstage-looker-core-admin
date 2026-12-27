import { createInMemoryTelemetryRecorder } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { createLiveLookerApiClient } from './liveClient';
import { LookerApiError } from './types';

const BASE = 'https://looker-a.example.test';
const SECRET = 's3cr3t-client-secret';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

type Responder = (call: Call) => { status: number; body: unknown };

function fakeFetch(responder: Responder) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: any) => {
    const call: Call = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body === undefined ? undefined : String(init.body),
    };
    calls.push(call);
    const { status, body } = responder(call);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  return { fetch, calls };
}

// Shapes from the official Looker API 4.0 reference (ApiAuth/login, User/all_users, Role/all_roles,
// Role/role_groups, Group/all_groups, Query/run_inline_query).
const LOGIN = { access_token: 'tok-1', token_type: 'Bearer', expires_in: 3600 };

const user = (i: number) => ({
  id: String(i),
  email: `User-${String(i).padStart(3, '0')}@Example.com`,
  is_disabled: false,
  is_service_account: false,
  role_ids: ['2'],
  group_ids: ['10'],
  credentials_google: { logged_in_at: '2026-01-01T10:00:00.000+00:00' },
  credentials_api3: [{ client_id: 'never-read' }],
});

function client(responder: Responder, extra: Record<string, unknown> = {}) {
  const f = fakeFetch(responder);
  const sleeps: number[] = [];
  let now = Date.parse('2026-01-10T00:00:00.000Z');
  const telemetry = createInMemoryTelemetryRecorder();
  const api = createLiveLookerApiClient({
    baseUrl: BASE,
    clientId: 'client-id',
    clientSecret: SECRET,
    fetch: f.fetch,
    telemetry,
    origin: 'JOB',
    now: () => now,
    sleep: async ms => {
      sleeps.push(ms);
    },
    ...extra,
  });
  return {
    api,
    calls: f.calls,
    sleeps,
    telemetry,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const isGroups = (c: Call) => new URL(c.url).pathname === '/api/4.0/groups';

const route =
  (
    routes: Record<string, (c: Call) => unknown>,
    statusOf?: (c: Call) => number,
  ) =>
  (c: Call) => {
    const path = new URL(c.url).pathname;
    const handler = routes[`${c.method} ${path}`];
    if (!handler) return { status: 404, body: { message: 'Not found' } };
    return { status: statusOf?.(c) ?? 200, body: handler(c) };
  };

describe('live Looker API client', () => {
  it('logs in once with a form body and sends `Authorization: token <t>` on every call', async () => {
    const { api, calls } = client(
      route({
        'POST /api/4.0/login': () => LOGIN,
        'GET /api/4.0/groups': () => [],
      }),
    );
    await api.listGroups();
    await api.listGroups();

    const logins = calls.filter(c => c.url.endsWith('/api/4.0/login'));
    expect(logins).toHaveLength(1);
    expect(logins[0].headers['content-type']).toBe(
      'application/x-www-form-urlencoded',
    );
    expect(new URLSearchParams(logins[0].body).get('client_id')).toBe(
      'client-id',
    );
    expect(new URLSearchParams(logins[0].body).get('client_secret')).toBe(
      SECRET,
    );
    const others = calls.filter(c => !c.url.endsWith('/login'));
    expect(others.map(c => c.headers.authorization)).toEqual([
      'token tok-1',
      'token tok-1',
    ]);
  });

  it('logs in again when the token is about to expire', async () => {
    const h = client(
      route({
        'POST /api/4.0/login': () => LOGIN,
        'GET /api/4.0/groups': () => [],
      }),
    );
    await h.api.listGroups();
    h.advance(3600_000 - 30_000); // inside the refresh margin
    await h.api.listGroups();
    expect(h.calls.filter(c => c.url.endsWith('/login'))).toHaveLength(2);
  });

  it('pages users with limit and offset and maps them', async () => {
    const all = Array.from({ length: 450 }, (_, i) => user(i + 1));
    const { api, calls } = client(
      route({
        'POST /api/4.0/login': () => LOGIN,
        'GET /api/4.0/users': c => {
          const q = new URL(c.url).searchParams;
          const offset = Number(q.get('offset'));
          return all.slice(offset, offset + Number(q.get('limit')));
        },
      }),
      { pageSize: 200 },
    );
    const users = await api.listUsers();
    const pages = calls.filter(
      c => new URL(c.url).pathname === '/api/4.0/users',
    );
    expect(pages.map(c => new URL(c.url).searchParams.get('offset'))).toEqual([
      '0',
      '200',
      '400',
    ]);
    // Without an order, two pages can hold the same user and miss another.
    expect(pages.map(c => new URL(c.url).searchParams.get('sorts'))).toEqual([
      'id',
      'id',
      'id',
    ]);
    expect(
      pages.every(c => new URL(c.url).searchParams.get('limit') === '200'),
    ).toBe(true);
    expect(users).toHaveLength(450);
    expect(users[0]).toEqual({
      id: '1',
      email: 'user-001@example.com',
      isDisabled: false,
      isServiceAccount: false,
      roleIds: ['2'],
      groupIds: ['10'],
      lastLoginAt: '2026-01-01T10:00:00.000Z',
    });
  });

  it('reads roles with their permissions and the groups of each role', async () => {
    const { api } = client(
      route({
        'POST /api/4.0/login': () => LOGIN,
        'GET /api/4.0/roles': () => [
          {
            id: '1',
            name: 'Admin',
            permission_set: { all_access: true, permissions: [] },
          },
          {
            id: '2',
            name: 'Viewer',
            permission_set: { all_access: false, permissions: ['access_data'] },
          },
        ],
        'GET /api/4.0/roles/2/groups': () => [
          { id: '10', name: 'looker-alpha-viewers' },
        ],
      }),
    );
    expect(await api.listRoles()).toEqual([
      { id: '1', name: 'Admin', permissions: [], allAccess: true },
      {
        id: '2',
        name: 'Viewer',
        permissions: ['access_data'],
        allAccess: false,
      },
    ]);
    expect(await api.listRoleGroupIds('2')).toEqual(['10']);
  });

  it('runs the activity query inline on the system__activity model', async () => {
    const { api, calls } = client(
      route({
        'POST /api/4.0/login': () => LOGIN,
        'POST /api/4.0/queries/run/json': () => [
          { 'user.email': 'user-001@example.com' },
        ],
      }),
    );
    const rows = await api.runSystemActivityQuery({
      view: 'user',
      fields: ['user.email', 'user_facts.last_ui_login_date'],
      limit: 5000,
    });
    expect(rows).toEqual([{ 'user.email': 'user-001@example.com' }]);
    const run = calls.find(c => c.url.includes('/queries/run/json'))!;
    expect(run.method).toBe('POST');
    expect(JSON.parse(run.body!)).toEqual({
      model: 'system__activity',
      view: 'user',
      fields: ['user.email', 'user_facts.last_ui_login_date'],
      query_timezone: 'UTC',
      limit: '5000',
    });
  });

  it('re-logs in once on a 401, then fails with LOOKER_AUTH', async () => {
    let groups = 0;
    const h = client(
      route(
        {
          'POST /api/4.0/login': () => LOGIN,
          'GET /api/4.0/groups': () => ({ message: 'nope' }),
        },
        c => (isGroups(c) && ++groups > 0 ? 401 : 200),
      ),
    );
    const err = await h.api.listGroups().catch(e => e);
    expect(err).toBeInstanceOf(LookerApiError);
    expect(err.code).toBe('LOOKER_AUTH');
    expect(h.calls.filter(c => c.url.endsWith('/login'))).toHaveLength(2);
    expect(groups).toBe(2);
  });

  it('retries 429 and 5xx with backoff, then fails and records telemetry', async () => {
    let n = 0;
    const h = client(
      route(
        {
          'POST /api/4.0/login': () => LOGIN,
          'GET /api/4.0/groups': () => ({ message: 'busy' }),
        },
        c => {
          if (!isGroups(c)) return 200;
          n += 1;
          return n === 1 ? 429 : 503;
        },
      ),
      { maxRetries: 2 },
    );
    const err = await h.api.listGroups().catch(e => e);
    expect(err.code).toBe('LOOKER_UNAVAILABLE');
    expect(n).toBe(3);
    expect(h.sleeps).toEqual([500, 1000]);
    expect(
      h.telemetry.events.map(e => [e.operation, e.outcome, e.origin]),
    ).toEqual([
      ['login', 'ok', 'JOB'],
      ['groups.list', 'error', 'JOB'],
    ]);
  });

  it('succeeds after a transient 503', async () => {
    let n = 0;
    const { api } = client(
      route(
        {
          'POST /api/4.0/login': () => LOGIN,
          'GET /api/4.0/groups': () => [{ id: '10', name: 'g' }],
        },
        c => (isGroups(c) && ++n === 1 ? 503 : 200),
      ),
    );
    expect(await api.listGroups()).toEqual([
      { id: '10', name: 'g', externallyManaged: false },
    ]);
  });

  it('names the field of an unexpected payload, without its value', async () => {
    const { api } = client(
      route({
        'POST /api/4.0/login': () => LOGIN,
        'GET /api/4.0/users': () => [
          { ...user(1), is_disabled: 'secret-looking-value' },
        ],
      }),
    );
    const err = await api.listUsers().catch(e => e);
    expect(err.code).toBe('LOOKER_PAYLOAD');
    expect(err.message).toContain('0.is_disabled');
    expect(err.message).not.toContain('secret-looking-value');
  });

  it('never puts the secret, the token or a response body in an error', async () => {
    const h = client(
      route(
        { 'POST /api/4.0/login': () => ({ message: `bad ${SECRET}` }) },
        () => 403,
      ),
    );
    const err = await h.api.listGroups().catch(e => e);
    expect(err.code).toBe('LOOKER_AUTH');
    const text = `${err.message} ${JSON.stringify(err)}`;
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('bad ');
  });

  it('refuses a base URL that is not HTTPS', () => {
    expect(() =>
      createLiveLookerApiClient({
        baseUrl: 'http://looker-a.example.test',
        clientId: 'a',
        clientSecret: 'b',
        origin: 'JOB',
      }),
    ).toThrow('HTTPS');
  });
});
