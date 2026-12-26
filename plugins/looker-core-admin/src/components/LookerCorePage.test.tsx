import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LookerApiError, lookerApiRef } from '../api';
import {
  context,
  fakeApi,
  renderPage,
  violations,
} from '../__testUtils__/testData';
import { LookerCorePage } from './LookerCorePage';

describe('the page of the plugin', () => {
  it('says that it is loading', async () => {
    await renderPage(fakeApi({ getContext: () => new Promise(() => {}) }));
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
  });

  it('says why nothing could be loaded, and retries from the keyboard', async () => {
    const getContext = jest
      .fn()
      .mockRejectedValueOnce(
        new LookerApiError('UPSTREAM_UNAVAILABLE', 'Database down', 503),
      )
      .mockResolvedValue(context());
    await renderPage(fakeApi({ getContext }));
    expect(screen.getByRole('alert')).toHaveTextContent('UPSTREAM_UNAVAILABLE');
    screen.getByRole('button', { name: 'Retry' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(
      await screen.findByRole('heading', { name: 'Environments' }),
    ).toBeInTheDocument();
  });

  it('says that the account has no access, and offers nothing', async () => {
    await renderPage(
      fakeApi({
        getContext: async () =>
          context({ request: false, readRequests: false }),
      }),
    );
    expect(screen.getByText('You have no access here')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('offers the views the permissions allow, and no other', async () => {
    const views = [
      { id: '', label: 'First', allowed: () => true, render: () => <p>1</p> },
      {
        id: 'second',
        label: 'Second',
        allowed: (p: { approve: boolean }) => p.approve,
        render: () => <p>secret</p>,
      },
    ];
    const open = (approve: boolean) =>
      renderInTestApp(
        <TestApiProvider
          apis={[
            [
              lookerApiRef,
              fakeApi({ getContext: async () => context({ approve }) }),
            ],
          ]}
        >
          <LookerCorePage views={views} />
        </TestApiProvider>,
        { routeEntries: ['/looker-core?view=second'] },
      );
    const first = await open(false);
    expect(screen.queryByText('secret')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    first.unmount();
    await open(true);
    expect(screen.getByText('secret')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Second' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('says in words that shadow mode applies nothing', async () => {
    await renderPage(
      fakeApi({
        getContext: async () => context({}, { shadowMode: true }),
      }),
    );
    expect(screen.getByText(/Shadow mode is on/)).toHaveTextContent(
      'recorded and audited, not applied',
    );
  });

  it('links to each environment and has no accessibility violation', async () => {
    await renderPage(fakeApi());
    expect(
      screen.getByRole('link', { name: 'Open Looker (Development)' }),
    ).toHaveAttribute('href', 'https://looker-dev.example.com');
    expect(await violations()).toEqual([]);
  });
});
