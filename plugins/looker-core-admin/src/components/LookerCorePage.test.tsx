import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { act, screen } from '@testing-library/react';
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
      await screen.findByRole('heading', { name: 'My seats' }),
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
    expect(screen.queryByText('1')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Second' }),
    ).not.toBeInTheDocument();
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

  it('says that a view may not be opened, instead of showing another one', async () => {
    await renderPage(fakeApi(), '/looker-core?view=admin');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'You may not open this view',
    );
    expect(
      screen.queryByRole('heading', { name: 'Environments' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Open Looker')).not.toBeInTheDocument();
  });

  it('shows my access to who may only read their requests', async () => {
    await renderPage(
      fakeApi({
        getContext: async () => context({ request: false, readRequests: true }),
      }),
    );
    expect(
      screen.getByRole('link', { name: 'Open Looker (Development)' }),
    ).toBeInTheDocument();
  });

  it('tags an environment in shadow mode, and only that one', async () => {
    const [dev] = context().environments;
    await renderPage(
      fakeApi({
        getContext: async () =>
          context(
            {},
            {
              environments: [
                { ...dev, shadowMode: true },
                { ...dev, id: 'prod', name: 'Production' },
              ],
            },
          ),
      }),
    );
    expect(screen.getAllByText('Shadow mode')).toHaveLength(1);
  });

  it.each([
    [401, 'Your session has expired'],
    [403, 'You do not have permission to see looker access'],
  ])('says what an HTTP %i means', async (status, words) => {
    await renderPage(
      fakeApi({
        getContext: async () => {
          throw new LookerApiError('X', 'y', status);
        },
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent(words);
  });

  it('has one main landmark with the title of the page, unless the app shows it', async () => {
    const view = await renderPage(fakeApi());
    expect(screen.getByRole('main')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'Looker access',
    );
    view.unmount();
    await renderInTestApp(
      <TestApiProvider apis={[[lookerApiRef, fakeApi()]]}>
        <LookerCorePage headed />
      </TestApiProvider>,
    );
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  });

  it('links each view to its query, and leads back to the first', async () => {
    const views = [
      { id: '', label: 'First', allowed: () => true, render: () => <p>1</p> },
      {
        id: 'second',
        label: 'Second',
        allowed: () => true,
        render: () => <p>2</p>,
      },
    ];
    await renderInTestApp(
      <TestApiProvider apis={[[lookerApiRef, fakeApi()]]}>
        <LookerCorePage views={views} />
      </TestApiProvider>,
      { routeEntries: ['/looker-core?view=second'] },
    );
    expect(screen.getByRole('link', { name: 'First' })).toHaveAttribute(
      'href',
      '/looker-core',
    );
    expect(screen.getByRole('link', { name: 'Second' })).toHaveAttribute(
      'href',
      '/looker-core?view=second',
    );
  });

  it('links each view by its query, on the address the page is at', async () => {
    const view = (id: string, label: string) => ({
      id,
      label,
      allowed: () => true,
      render: () => <p>{label}</p>,
    });
    await renderInTestApp(
      <TestApiProvider apis={[[lookerApiRef, fakeApi()]]}>
        <LookerCorePage views={[view('', 'First'), view('second', 'Second')]} />
      </TestApiProvider>,
      { routeEntries: ['/looker-core'] },
    );
    expect(await screen.findByRole('link', { name: 'Second' })).toHaveAttribute(
      'href',
      '/looker-core?view=second',
    );
  });

  it('offers no choice of view with a single one, unless another was asked for', async () => {
    const view = await renderPage(fakeApi());
    expect(
      screen.queryByRole('navigation', { name: 'Looker pages' }),
    ).not.toBeInTheDocument();
    view.unmount();
    await renderPage(fakeApi(), '/looker-core?view=nothing');
    expect(
      screen.getByRole('navigation', { name: 'Looker pages' }),
    ).toBeInTheDocument();
  });

  it('leaves the focus where the person put it while Retry runs', async () => {
    let answer!: (value: ReturnType<typeof context>) => void;
    const getContext = jest
      .fn()
      .mockRejectedValueOnce(new LookerApiError('X', 'Down', 503))
      .mockImplementation(
        () =>
          new Promise(resolve => {
            answer = resolve;
          }),
      );
    await renderPage(fakeApi({ getContext }));
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const elsewhere = document.createElement('button');
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    await act(async () => answer(context()));
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });
});
