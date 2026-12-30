import { LookerApiError } from '../api';
/** Sample data of the tests: invented environments and accounts (`example.com`). */
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import type {
  AccessRequestDto,
  LookerContext,
  ManagedGroup,
  MeResponse,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import axe from 'axe-core';
import { lookerApiRef, type LookerApi } from '../api';
import { LookerCorePage } from '../components/LookerCorePage';

export const context = (
  permissions: Partial<LookerContext['permissions']> = {},
  extra: Partial<LookerContext> = {},
): LookerContext => ({
  shadowMode: false,
  minJustificationLength: 1,
  environments: [
    {
      id: 'dev',
      name: 'Development',
      url: 'https://looker-dev.example.com',
      shadowMode: false,
    },
  ],
  tiers: [
    {
      id: 'viewer',
      displayName: 'Viewer',
      licenceTier: 'viewer',
      requiresApproval: false,
    },
  ],
  permissions: {
    request: true,
    readRequests: true,
    approve: false,
    replace: false,
    report: false,
    readAdmin: false,
    manage: false,
    ...permissions,
  },
  decides: false,
  ...extra,
});

export const groups: ManagedGroup[] = [
  {
    id: 'dev:alpha-viewers@example.com',
    env: 'dev',
    domain: 'domain-alpha',
    roleTier: 'viewer',
    groupEmail: 'alpha-viewers@example.com',
    managerEmail: 'manager@example.com',
    preApproved: true,
    active: true,
  },
];
export const VIEW = groups[0].id;

export const me = (extra: Partial<MeResponse> = {}): MeResponse => ({
  email: 'user-001@example.com',
  seats: [],
  requests: [],
  ...extra,
});

export const accessRequest = (
  extra: Partial<AccessRequestDto> = {},
): AccessRequestDto => ({
  id: '00000000-0000-4000-8000-000000000001',
  requestType: 'grant',
  requesterEmail: 'user-001@example.com',
  targetEmail: 'user-001@example.com',
  groupId: VIEW,
  status: 'pending_approval',
  createdAt: '2026-12-01T10:00:00.000Z',
  ...extra,
});

/** A fake of the backend: every call a test does not give fails loudly. */
export function fakeApi(calls: Partial<LookerApi> = {}): LookerApi {
  const given: Partial<LookerApi> = {
    getContext: async () => context(),
    getMe: async () => me(),
    listGroups: async () => groups,
    ...calls,
  };
  return new Proxy(given as LookerApi, {
    get: (target, name: keyof LookerApi) =>
      target[name] ??
      (async () => {
        throw new Error(`not expected: ${String(name)}`);
      }),
  });
}

export const renderPage = (api: LookerApi, path = '/looker-core') =>
  renderInTestApp(
    <TestApiProvider apis={[[lookerApiRef, api]]}>
      <LookerCorePage />
    </TestApiProvider>,
    { routeEntries: [path] },
  );

/** The accessibility rules jsdom can run (colour contrast is measured in a browser). */
export async function violations(node: Element = document.body) {
  const result = await axe.run(node, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  return result.violations.map(v => `${v.id}: ${v.nodes[0]?.html}`);
}

/** The answer of the started backend to a person without a catalog e-mail (plugin.test.ts): `details` is no list. */
export const noEmail = () =>
  new LookerApiError(
    'UNAUTHENTICATED',
    'The signed-in user has no e-mail in the catalog (spec.profile.email)',
    401,
    { userEntityRef: 'user:default/nameless' } as any,
  );
