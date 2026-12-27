import { z } from 'zod';
import type { TelemetryRecorder } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { TelemetryOrigin } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { normalizeEmail } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import {
  LookerApiError,
  type LookerApiClient,
  type LookerGroup,
  type LookerRole,
  type LookerUser,
  type SystemActivityQuery,
} from './types';

/** The subset of `fetch` the client uses (injectable for tests). @public */
export type LookerFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** @public */
export interface LiveLookerApiClientOptions {
  /** Instance URL, HTTPS only; the API lives under `/api/4.0`. */
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  origin: TelemetryOrigin;
  telemetry?: TelemetryRecorder;
  fetch?: LookerFetch;
  /** Users per page (default 200). */
  pageSize?: number;
  /** Retries after a 429 or 5xx (default 3), with exponential backoff from 500 ms. */
  maxRetries?: number;
  /** Per-request timeout in ms (default 30 000). */
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A token is renewed this long before `expires_in` runs out. */
const TOKEN_MARGIN_MS = 60_000;
const BACKOFF_BASE_MS = 500;

// Response shapes, tolerant to new fields (Looker API 4.0 reference, see types.ts).
const loginSchema = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});
const credentials = z
  .looseObject({ logged_in_at: z.string().nullish() })
  .nullish();
// Sign-in credentials that carry `logged_in_at` (all_users: every credentials_* except api3 and totp).
const SIGN_IN_CREDENTIALS = [
  'credentials_email',
  'credentials_embed',
  'credentials_google',
  'credentials_ldap',
  'credentials_looker_openid',
  'credentials_oidc',
  'credentials_saml',
  'credentials_workforce',
] as const;
const userSchema = z.looseObject({
  id: z.coerce.string(),
  email: z.string().nullish(),
  is_disabled: z.boolean().nullish(),
  is_service_account: z.boolean().nullish(),
  role_ids: z.array(z.coerce.string()).nullish(),
  group_ids: z.array(z.coerce.string()).nullish(),
  ...Object.fromEntries(SIGN_IN_CREDENTIALS.map(k => [k, credentials])),
});
const roleSchema = z.looseObject({
  id: z.coerce.string(),
  name: z.string(),
  permission_set: z
    .looseObject({
      all_access: z.boolean().nullish(),
      permissions: z.array(z.string()).nullish(),
    })
    .nullish(),
});
const groupSchema = z.looseObject({
  id: z.coerce.string(),
  name: z.string(),
  externally_managed: z.boolean().nullish(),
  external_group_id: z.string().nullish(),
});
const rowsSchema = z.array(z.record(z.string(), z.unknown()));

function parse<T>(schema: z.ZodType<T>, body: unknown, operation: string): T {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  const paths = [
    ...new Set(r.error.issues.map(i => i.path.join('.') || '(root)')),
  ];
  throw new LookerApiError(
    'LOOKER_PAYLOAD',
    `${operation}: unexpected response shape at ${paths.join(', ')}`,
  );
}

function latest(values: Array<string | null | undefined>): string | undefined {
  const times = values
    .filter((v): v is string => !!v)
    .map(v => Date.parse(v))
    .filter(t => !Number.isNaN(t));
  return times.length ? new Date(Math.max(...times)).toISOString() : undefined;
}

function toUser(u: z.infer<typeof userSchema>): LookerUser {
  const record = u as Record<string, unknown>;
  const lastLoginAt = latest(
    SIGN_IN_CREDENTIALS.map(
      k =>
        (record[k] as { logged_in_at?: string | null } | null | undefined)
          ?.logged_in_at,
    ),
  );
  return {
    id: u.id,
    ...(u.email ? { email: normalizeEmail(u.email) } : {}),
    isDisabled: !!u.is_disabled,
    isServiceAccount: !!u.is_service_account,
    roleIds: u.role_ids ?? [],
    groupIds: u.group_ids ?? [],
    ...(lastLoginAt ? { lastLoginAt } : {}),
  };
}

const USER_FIELDS = [
  'id',
  'email',
  'is_disabled',
  'is_service_account',
  'role_ids',
  'group_ids',
  ...SIGN_IN_CREDENTIALS,
].join(',');

/**
 * Read-only Looker API 4.0 client (ADR 0002). Login: `POST /api/4.0/login` with `client_id` and `client_secret` as
 * form body, token sent as `Authorization: token <t>`
 * (https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/ApiAuth/login,
 * https://docs.cloud.google.com/looker/docs/api-auth). The token is cached in memory until `expires_in` minus a
 * margin and renewed once on a 401. Nothing here logs; errors never carry a credential, a token or a body.
 *
 * @public
 */
export function createLiveLookerApiClient(
  options: LiveLookerApiClientOptions,
): LookerApiClient {
  const base = new URL(options.baseUrl);
  if (base.protocol !== 'https:') {
    throw new LookerApiError(
      'LOOKER_HTTP',
      'The Looker base URL must use HTTPS',
    );
  }
  const apiRoot = `${base.origin}/api/4.0`;
  const doFetch: LookerFetch =
    options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? (ms => new Promise<void>(res => setTimeout(res, ms)));
  const maxRetries = options.maxRetries ?? 3;
  const pageSize = options.pageSize ?? 200;
  const timeoutMs = options.timeoutMs ?? 30_000;

  let token: { value: string; expiresAt: number } | undefined;

  const tracked = <T>(operation: string, fn: () => Promise<T>) =>
    options.telemetry
      ? options.telemetry.track(
          { target: 'looker', operation, origin: options.origin },
          fn,
        )
      : fn();

  /** One HTTP exchange with bounded retries on 429 and 5xx; never reads the body of a failure. */
  async function exchange(
    operation: string,
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ): Promise<{ status: number; body?: unknown }> {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await doFetch(url, {
          ...init,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        // Network error or timeout: the cause may quote the URL or headers, so it is not propagated.
        res = undefined;
      }
      const retryable = !res || res.status === 429 || res.status >= 500;
      if (res?.ok) return { status: res.status, body: await res.json() };
      if (!retryable) return { status: res!.status };
      if (attempt >= maxRetries) {
        throw new LookerApiError(
          'LOOKER_UNAVAILABLE',
          `${operation}: ${res ? `HTTP ${res.status}` : 'no response'} after ${
            attempt + 1
          } attempts`,
          res?.status,
        );
      }
      await sleep(BACKOFF_BASE_MS * 2 ** attempt);
    }
  }

  async function login(): Promise<string> {
    return tracked('login', async () => {
      const form = new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
      });
      const r = await exchange('login', `${apiRoot}/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      if (r.body === undefined) {
        throw new LookerApiError(
          'LOOKER_AUTH',
          `login: HTTP ${r.status}`,
          r.status,
        );
      }
      const t = parse(loginSchema, r.body, 'login');
      token = {
        value: t.access_token,
        expiresAt: now() + t.expires_in * 1000 - TOKEN_MARGIN_MS,
      };
      return t.access_token;
    });
  }

  async function bearer(): Promise<string> {
    return token && now() < token.expiresAt ? token.value : login();
  }

  async function call(
    operation: string,
    method: 'GET' | 'POST',
    path: string,
    query?: Record<string, string>,
    body?: unknown,
  ): Promise<unknown> {
    const url = `${apiRoot}${path}${
      query ? `?${new URLSearchParams(query)}` : ''
    }`;
    let t = await bearer();
    return tracked(operation, async () => {
      for (let relogged = false; ; relogged = true) {
        const r = await exchange(operation, url, {
          method,
          headers: {
            authorization: `token ${t}`,
            accept: 'application/json',
            ...(body !== undefined
              ? { 'content-type': 'application/json' }
              : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (r.body !== undefined) return r.body;
        if (r.status === 401 && !relogged) {
          token = undefined;
          t = await login();
          continue;
        }
        throw new LookerApiError(
          r.status === 401 || r.status === 403 ? 'LOOKER_AUTH' : 'LOOKER_HTTP',
          `${operation}: HTTP ${r.status}`,
          r.status,
        );
      }
    });
  }

  return {
    async listUsers() {
      const users: LookerUser[] = [];
      for (let offset = 0; ; offset += pageSize) {
        const page = parse(
          z.array(userSchema),
          await call('users.list', 'GET', '/users', {
            fields: USER_FIELDS,
            // An order of its own: without one, two pages may repeat a user and miss another.
            sorts: 'id',
            limit: String(pageSize),
            offset: String(offset),
          }),
          'users.list',
        );
        users.push(...page.map(toUser));
        if (page.length < pageSize) return users;
      }
    },

    async listRoles(): Promise<LookerRole[]> {
      const roles = parse(
        z.array(roleSchema),
        await call('roles.list', 'GET', '/roles'),
        'roles.list',
      );
      return roles.map(r => ({
        id: r.id,
        name: r.name,
        permissions: r.permission_set?.permissions ?? [],
        allAccess: !!r.permission_set?.all_access,
      }));
    },

    async listRoleGroupIds(roleId) {
      const groups = parse(
        z.array(groupSchema),
        await call(
          'roles.groups',
          'GET',
          `/roles/${encodeURIComponent(roleId)}/groups`,
        ),
        'roles.groups',
      );
      return groups.map(g => g.id);
    },

    async listGroups(): Promise<LookerGroup[]> {
      const groups: LookerGroup[] = [];
      for (let offset = 0; ; offset += pageSize) {
        const page = parse(
          z.array(groupSchema),
          await call('groups.list', 'GET', '/groups', {
            sorts: 'id',
            limit: String(pageSize),
            offset: String(offset),
          }),
          'groups.list',
        );
        groups.push(
          ...page.map(g => ({
            id: g.id,
            name: g.name,
            externallyManaged: !!g.externally_managed,
            ...(g.external_group_id
              ? { externalGroupId: g.external_group_id }
              : {}),
          })),
        );
        if (page.length < pageSize) return groups;
      }
    },

    async runSystemActivityQuery(q: SystemActivityQuery) {
      // The body is a Query: `limit` is a string there (run_inline_query reference).
      const body = {
        model: 'system__activity',
        view: q.view,
        fields: q.fields,
        // Timestamps without an offset in the answer are then UTC.
        query_timezone: 'UTC',
        ...(q.filters ? { filters: q.filters } : {}),
        ...(q.sorts ? { sorts: q.sorts } : {}),
        ...(q.limit !== undefined ? { limit: String(q.limit) } : {}),
      };
      return parse(
        rowsSchema,
        await call(
          'activity.query',
          'POST',
          '/queries/run/json',
          undefined,
          body,
        ),
        'activity.query',
      );
    },
  };
}
