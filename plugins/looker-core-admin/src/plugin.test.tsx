import { PageBlueprint } from '@backstage/frontend-plugin-api';
import { EntityProvider } from '@backstage/plugin-catalog-react';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { Route, Routes } from 'react-router-dom';
import { lookerApiRef } from './api';
import { fakeApi } from './__testUtils__/testData';

jest.mock('@backstage/frontend-plugin-api', () => {
  const actual = jest.requireActual('@backstage/frontend-plugin-api');
  return {
    ...actual,
    PageBlueprint: { make: jest.fn(o => actual.PageBlueprint.make(o)) },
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
  expect(
    await screen.findByRole('heading', { name: 'Looker access' }),
  ).toBeInTheDocument();
}

describe('looker-core-admin frontend plugin', () => {
  it('is the default export, with the plugin id looker-core-admin', () => {
    const { lookerCoreAdminPlugin } = require('./plugin');
    expect(require('./index').default).toBe(lookerCoreAdminPlugin);
    expect(lookerCoreAdminPlugin.pluginId).toBe('looker-core-admin');
  });

  it('new frontend system: the page extension loads the page', async () => {
    const { LOOKER_CORE_PATH } = require('./plugin');
    const { params } = jest.mocked(PageBlueprint.make).mock.calls[0][0] as any;
    expect(params.path).toBe(LOOKER_CORE_PATH);
    await expectPage(await params.loader());
  });

  it('legacy export: the routed page is the same', async () => {
    const { LookerCoreAdminPage } = require('./plugin');
    await expectPage(<LookerCoreAdminPage />);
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
