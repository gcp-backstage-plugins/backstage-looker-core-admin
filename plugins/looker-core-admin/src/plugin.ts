import {
  createApiFactory as createLegacyApiFactory,
  createComponentExtension,
  createPlugin,
  createRoutableExtension,
  createRouteRef as createLegacyRouteRef,
  discoveryApiRef as legacyDiscoveryApiRef,
  fetchApiRef as legacyFetchApiRef,
} from '@backstage/core-plugin-api';
import {
  ApiBlueprint,
  createApiFactory,
  createFrontendPlugin,
  createRouteRef,
  discoveryApiRef,
  fetchApiRef,
  PageBlueprint,
} from '@backstage/frontend-plugin-api';
import {
  EntityCardBlueprint,
  EntityContentBlueprint,
} from '@backstage/plugin-catalog-react/alpha';
import { LOOKER_CORE_ADMIN_PLUGIN_ID } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { createElement } from 'react';
import { lookerApiRef, LookerCoreAdminClient } from './api';
import { isLookerEntity } from './entity';

/** Default path of the plugin page (spec §4.4); adopters change it with the page extension's `path` config. */
export const LOOKER_CORE_PATH = '/looker-core';

const rootRouteRef = createRouteRef();

/** A magnifier over bars, drawn here so that the navigation entry costs no icon library. */
const icon = createElement(
  'svg',
  {
    viewBox: '0 0 24 24',
    width: '1em',
    height: '1em',
    fill: 'currentColor',
    'aria-hidden': true,
  },
  createElement('path', {
    d: 'M10 2a8 8 0 0 1 6.3 12.9l5.4 5.4-1.4 1.4-5.4-5.4A8 8 0 1 1 10 2Zm0 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12ZM7 9h2v5H7V9Zm4-3h2v8h-2V6Z',
  }),
);

const lookerApi = ApiBlueprint.make({
  params: defineParams =>
    defineParams(
      createApiFactory({
        api: lookerApiRef,
        deps: { discoveryApi: discoveryApiRef, fetchApi: fetchApiRef },
        factory: deps => new LookerCoreAdminClient(deps),
      }),
    ),
});

const lookerPage = PageBlueprint.make({
  params: {
    path: LOOKER_CORE_PATH,
    routeRef: rootRouteRef,
    title: 'Looker access',
    loader: () =>
      import('./components/LookerCorePage').then(m =>
        createElement(m.LookerCorePage, { headed: true }),
      ),
  },
});

const lookerCard = EntityCardBlueprint.make({
  params: {
    filter: isLookerEntity,
    loader: () =>
      import('./components/EntityViews').then(m =>
        createElement(m.EntityLookerCoreCard),
      ),
  },
});

const lookerTab = EntityContentBlueprint.make({
  params: {
    path: '/looker',
    title: 'Looker',
    filter: isLookerEntity,
    loader: () =>
      import('./components/EntityViews').then(m =>
        createElement(m.EntityLookerCoreContent),
      ),
  },
});

/**
 * Frontend plugin of looker-core-admin (new frontend system).
 *
 * @public
 */
export const lookerCoreAdminPlugin = createFrontendPlugin({
  pluginId: LOOKER_CORE_ADMIN_PLUGIN_ID,
  title: 'Looker access',
  icon,
  info: { packageJson: () => import('../package.json') },
  routes: { root: rootRouteRef },
  extensions: [lookerApi, lookerPage, lookerCard, lookerTab],
});

const legacyRootRouteRef = createLegacyRouteRef({
  id: LOOKER_CORE_ADMIN_PLUGIN_ID,
});

/**
 * Legacy frontend system export of the same plugin (SUITE.md §3), for apps not yet on the new frontend system.
 *
 * @public
 */
export const lookerCoreAdminLegacyPlugin = createPlugin({
  id: LOOKER_CORE_ADMIN_PLUGIN_ID,
  apis: [
    createLegacyApiFactory({
      api: lookerApiRef,
      deps: {
        discoveryApi: legacyDiscoveryApiRef,
        fetchApi: legacyFetchApiRef,
      },
      factory: deps => new LookerCoreAdminClient(deps),
    }),
  ],
  routes: { root: legacyRootRouteRef },
});

/**
 * The page of the plugin for the legacy frontend system: mount it at `/looker-core` in the app's routes.
 *
 * @public
 */
export const LookerCoreAdminPage = lookerCoreAdminLegacyPlugin.provide(
  createRoutableExtension({
    name: 'LookerCoreAdminPage',
    component: () =>
      import('./components/LookerCorePage').then(m => m.LookerCorePage),
    mountPoint: legacyRootRouteRef,
  }),
);

/** The card of a team's seats, for an entity page of the legacy frontend system. @public */
export const EntityLookerCoreCard = lookerCoreAdminLegacyPlugin.provide(
  createComponentExtension({
    name: 'EntityLookerCoreCard',
    component: {
      lazy: () =>
        import('./components/EntityViews').then(m => m.EntityLookerCoreCard),
    },
  }),
);

/** The tab of a team's seats and members, for an entity page of the legacy frontend system. @public */
export const EntityLookerCoreContent = lookerCoreAdminLegacyPlugin.provide(
  createComponentExtension({
    name: 'EntityLookerCoreContent',
    component: {
      lazy: () =>
        import('./components/EntityViews').then(m => m.EntityLookerCoreContent),
    },
  }),
);
