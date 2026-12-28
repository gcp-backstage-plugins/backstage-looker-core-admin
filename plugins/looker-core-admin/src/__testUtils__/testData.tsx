/** Sample data of the tests: invented environments and accounts (`example.com`). */
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import type { LookerContext } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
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

/** A fake of the backend: every call a test does not give fails loudly. */
export function fakeApi(calls: Partial<LookerApi> = {}): LookerApi {
  const given: Partial<LookerApi> = {
    getContext: async () => context(),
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
