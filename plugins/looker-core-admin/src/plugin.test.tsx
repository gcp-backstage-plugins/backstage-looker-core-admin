import { PageBlueprint } from '@backstage/frontend-plugin-api';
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
});
