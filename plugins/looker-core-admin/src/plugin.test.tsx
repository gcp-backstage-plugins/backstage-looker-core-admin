import { PageBlueprint } from '@backstage/frontend-plugin-api';
import { EntityProvider } from '@backstage/plugin-catalog-react';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { Route, Routes } from 'react-router-dom';
import { lookerApiRef } from './api';
import { fakeApi } from './__testUtils__/testData';

jest.mock('@backstage/plugin-catalog-react/alpha', () => {
  const actual = jest.requireActual('@backstage/plugin-catalog-react/alpha');
  const spied: Record<string, unknown> = {};
  // Read on demand: spreading the module would read it while it is still being loaded.
  return new Proxy(actual, {
    get: (target, name: string) => {
      if (!/^Entity(Card|Content)Blueprint$/.test(name)) return target[name];
      spied[name] ??= { make: jest.fn(o => target[name].make(o)) };
      return spied[name];
    },
  });
});

jest.mock('@backstage/frontend-plugin-api', () => {
  const actual = jest.requireActual('@backstage/frontend-plugin-api');
  return {
    ...actual,
    PageBlueprint: { make: jest.fn(o => actual.PageBlueprint.make(o)) },
    createFrontendPlugin: jest.fn(o => actual.createFrontendPlugin(o)),
  };
});

async function expectPage(element: ReactElement) {
  await renderInTestApp(
    <TestApiProvider apis={[[lookerApiRef, fakeApi()]]}>
      <Routes>
        <Route path="/looker-core" element={element} />
      </Routes>
    </TestApiProvider>,
    { routeEntries: ['/looker-core'] },
  );
  expect(await screen.findByRole('main')).toBeInTheDocument();
}

describe('looker-core-admin frontend plugin', () => {
  it('is the default export, with the plugin id looker-core-admin', () => {
    const { lookerCoreAdminPlugin } = require('./plugin');
    expect(require('./index').default).toBe(lookerCoreAdminPlugin);
    expect(lookerCoreAdminPlugin.pluginId).toBe('looker-core-admin');
  });

  it('gives the navigation entry an icon', () => {
    const { createFrontendPlugin } = require('@backstage/frontend-plugin-api');
    require('./plugin');
    expect(createFrontendPlugin).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Looker access',
        icon: expect.anything(),
      }),
    );
  });

  it('new frontend system: the page extension loads the page', async () => {
    const { LOOKER_CORE_PATH } = require('./plugin');
    const { params } = jest.mocked(PageBlueprint.make).mock.calls[0][0] as any;
    expect(params.path).toBe(LOOKER_CORE_PATH);
    await expectPage(await params.loader());
  });

  it('new frontend system: the app shows the title, so the page adds none', async () => {
    require('./plugin');
    const { params } = jest.mocked(PageBlueprint.make).mock.calls[0][0] as any;
    await expectPage(await params.loader());
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  });

  it('legacy export: the routed page is the same', async () => {
    const { LookerCoreAdminPage } = require('./plugin');
    await expectPage(<LookerCoreAdminPage />);
  });

  it('new frontend system: the card and the tab are offered on a team, and only there', async () => {
    require('./plugin');
    const entity = (annotations?: Record<string, string>) => ({
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Group',
      metadata: { name: 'a', annotations },
    });
    const {
      EntityCardBlueprint,
      EntityContentBlueprint,
    } = require('@backstage/plugin-catalog-react/alpha');
    for (const blueprint of [EntityCardBlueprint, EntityContentBlueprint]) {
      const { params } = blueprint.make.mock.calls[0][0];
      expect(params.filter(entity())).toBe(false);
      expect(
        params.filter(entity({ 'looker-core.io/domain': 'domain-alpha' })),
      ).toBe(true);
      expect(await params.loader()).toBeTruthy();
    }
    const content = EntityContentBlueprint.make.mock.calls[0][0].params;
    expect([content.path, content.title]).toEqual(['/looker', 'Looker']);
  });

  it('legacy export: the card and the tab of an entity', async () => {
    const {
      EntityLookerCoreCard,
      EntityLookerCoreContent,
    } = require('./plugin');
    for (const Element of [EntityLookerCoreCard, EntityLookerCoreContent]) {
      const view = await renderInTestApp(
        <TestApiProvider
          apis={[
            [
              lookerApiRef,
              fakeApi({
                getTeamSeats: async () => ({ groups: [], hidden: 0 }),
              }),
            ],
          ]}
        >
          <EntityProvider
            entity={{
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'Domain',
              metadata: {
                name: 'alpha',
                annotations: { 'looker-core.io/domain': 'domain-alpha' },
              },
            }}
          >
            <Element />
          </EntityProvider>
        </TestApiProvider>,
      );
      expect(
        await screen.findByText('No managed group for this entity'),
      ).toBeInTheDocument();
      view.unmount();
    }
  });
});
