import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LookerApiError } from '../api';
import {
  accessRequest,
  context,
  fakeApi,
  me,
  noEmail,
  renderPage,
  VIEW,
  violations,
  groups,
} from '../__testUtils__/testData';

const LABEL = 'Development · domain-alpha · Viewer';
const seat = {
  id: 's1',
  groupId: VIEW,
  userEmail: 'user-001@example.com',
  status: 'active',
  provisionedAt: '2026-11-02T09:00:00.000Z',
};

async function choose(field: RegExp, option: string) {
  await userEvent.click(screen.getByRole('button', { name: field }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

// Forms driven key by key: more than the default on a busy runner.
jest.setTimeout(30_000);

describe('My access', () => {
  it('shows my seats with their link and says what is not read yet', async () => {
    await renderPage(fakeApi({ getMe: async () => me({ seats: [seat] }) }));
    const item = screen.getByRole('heading', { name: LABEL }).closest('li')!;
    expect(item).toHaveTextContent('Since:2026-11-02');
    expect(item).toHaveTextContent('Last activity:Not read');
    expect(
      within(item).getByRole('link', { name: `Open Looker for ${LABEL}` }),
    ).toHaveAttribute('href', 'https://looker-dev.example.com');
    expect(screen.getByText(/Come back here/)).toBeInTheDocument();
    expect(screen.queryByText(/No message/)).not.toBeInTheDocument();
    expect(screen.queryByText(/not read from Looker/)).not.toBeInTheDocument();
    expect(await violations()).toEqual([]);
  });

  it('says where each request stands, in words, with its place', async () => {
    await renderPage(
      fakeApi({
        getMe: async () =>
          me({
            requests: [
              accessRequest({
                id: 'a',
                status: 'withdrawn',
              }),
              accessRequest({ id: 'b', status: 'queued', queuePosition: 3 }),
            ],
          }),
      }),
    );
    expect(screen.getByText('In the waiting list')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('Withdrawn')).toBeInTheDocument();
    expect(
      screen.getAllByRole('button', { name: /^Withdraw the request/ }),
    ).toHaveLength(1);
  });

  it('says why the waiting list does not move when the limit is below the seats held', async () => {
    await renderPage(
      fakeApi({
        getMe: async () =>
          me({
            requests: [
              accessRequest({
                status: 'queued',
                queuePosition: 1,
                capBelowHeld: true,
              }),
            ],
          }),
      }),
    );
    expect(
      await screen.findByText(/the limit is now below the seats already held/),
    ).toBeInTheDocument();
  });

  it('gives the answer of the rules before sending, then sends', async () => {
    const previewRequest = jest.fn(async () => ({
      outcome: 'queue',
      queuePosition: 2,
    }));
    const createRequest = jest.fn(async () =>
      accessRequest({ status: 'queued', queuePosition: 2 }),
    );
    await renderPage(fakeApi({ previewRequest, createRequest }));
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    expect(
      await screen.findByText(
        /you would be number 2 in the waiting list\. No date can be given/,
      ),
    ).toBeInTheDocument();
    expect(createRequest).not.toHaveBeenCalled();
    await userEvent.type(
      screen.getByRole('textbox', { name: /Why you need/ }),
      'Dashboards',
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Send the request' }),
    );
    expect(createRequest).toHaveBeenCalledWith({
      requestType: 'grant',
      groupId: VIEW,
      justification: 'Dashboards',
    });
    expect(
      await screen.findByText(
        /you are in the waiting list, number 2\..*No date can be given/,
      ),
    ).toBeInTheDocument();
  });

  it('shows the message of a refused send whose details are no list', async () => {
    await renderPage(
      fakeApi({
        previewRequest: async () => ({ outcome: 'approve' }),
        createRequest: async () => {
          throw noEmail();
        },
      }),
    );
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    await userEvent.type(
      screen.getByRole('textbox', { name: /Why you need/ }),
      'Dashboards',
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Send the request' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'has no e-mail in the catalog',
    );
  });

  it('does not let a refused request be sent, and says why', async () => {
    await renderPage(
      fakeApi({
        previewRequest: async () => ({
          outcome: 'refused',
          reason: 'ALREADY_MEMBER',
        }),
      }),
    );
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    expect(
      await screen.findByText(/already has a seat in this group/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Send the request' }),
    ).toBeDisabled();
  });

  it('withdraws after a confirmation, and keeps the dialog on a failure', async () => {
    const withdrawRequest = jest
      .fn()
      .mockRejectedValueOnce(
        new LookerApiError('UPSTREAM_UNAVAILABLE', 'Down', 503),
      )
      .mockResolvedValue(accessRequest());
    await renderPage(
      fakeApi({
        getMe: async () => me({ requests: [accessRequest()] }),
        withdrawRequest,
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Withdraw the request for ${LABEL}` }),
    );
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Withdraw' });
    await userEvent.click(confirm);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'UPSTREAM_UNAVAILABLE',
    );
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    expect(withdrawRequest).toHaveBeenCalledTimes(2);
  });

  it('gives a seat up only with a reason', async () => {
    const createRequest = jest.fn(async () => accessRequest());
    await renderPage(
      fakeApi({
        getMe: async () => me({ seats: [seat] }),
        createRequest,
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Give up this seat: ${LABEL}` }),
    );
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', {
      name: 'Give up the seat',
    });
    await userEvent.click(confirm);
    expect(createRequest).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByRole('textbox'), 'Moved team');
    await userEvent.click(confirm);
    expect(createRequest).toHaveBeenCalledWith({
      requestType: 'revoke',
      groupId: VIEW,
      justification: 'Moved team',
    });
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByText(
        'Recorded. See "My open requests" until it is applied.',
      ),
    ).toBeInTheDocument();
  });

  it('offers no action without the permission to ask', async () => {
    await renderPage(
      fakeApi({
        getContext: async () => context({ request: false }),
        getMe: async () => me({ seats: [seat], requests: [accessRequest()] }),
      }),
    );
    expect(
      screen.queryByRole('button', { name: /Give up|Withdraw|Send/ }),
    ).not.toBeInTheDocument();
  });

  const shadowed = () => {
    const [dev] = context().environments;
    return context(
      {},
      { shadowMode: true, environments: [{ ...dev, shadowMode: true }] },
    );
  };

  it('promises nothing in shadow mode', async () => {
    const createRequest = jest.fn(async () =>
      accessRequest({ status: 'approved' }),
    );
    await renderPage(
      fakeApi({
        getContext: async () => shadowed(),
        getMe: async () => me({ seats: [seat] }),
        previewRequest: async () => ({ outcome: 'provision' }),
        createRequest,
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Give up this seat: ${LABEL}` }),
    );
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Shadow mode: nothing is applied',
    );
    expect(screen.getByRole('dialog')).not.toHaveTextContent('You lose access');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    expect(
      await screen.findByText(/you would get access right away/i),
    ).toHaveTextContent('nothing is applied');
    await userEvent.type(
      screen.getByRole('textbox', { name: /Why you need/ }),
      'Dashboards',
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Send the request' }),
    );
    expect(await screen.findByText(/^Sent\./)).toHaveTextContent(
      'nothing is applied',
    );
  });

  it('reads the list again after a refusal too, and offers no more what is gone', async () => {
    const getMe = jest
      .fn()
      .mockResolvedValueOnce(me({ requests: [accessRequest()] }))
      .mockResolvedValue(
        me({ requests: [accessRequest({ status: 'withdrawn' })] }),
      );
    await renderPage(
      fakeApi({
        getMe,
        withdrawRequest: async () => {
          throw new LookerApiError('NOT_PENDING', 'Not waiting', 409);
        },
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Withdraw the request for ${LABEL}` }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Withdraw' }),
    );
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'not waiting any more',
    );
    expect(
      within(dialog).queryByRole('button', { name: 'Withdraw' }),
    ).not.toBeInTheDocument();
    expect(getMe).toHaveBeenCalledTimes(2);
    // The footer's button, after the cross of the dialog.
    await userEvent.click(
      within(dialog).getAllByRole('button', { name: 'Close' })[1],
    );
    expect(screen.getByText('Withdrawn')).toBeInTheDocument();
    // The element itself: `body` holds every text of the page.
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
    expect(document.activeElement).toHaveTextContent('My open requests');
  });

  it('moves the focus to what happened after an action', async () => {
    await renderPage(
      fakeApi({
        getMe: async () => me({ requests: [accessRequest()] }),
        withdrawRequest: async () => accessRequest({ status: 'withdrawn' }),
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Withdraw the request for ${LABEL}` }),
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Withdraw',
      }),
    );
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('role', 'status'),
    );
    expect(document.activeElement).toHaveTextContent('Request withdrawn.');
  });

  it.each([
    [
      true,
      'The manager of this group (manager@example.com) or a default approver',
    ],
    [false, 'A default approver'],
  ])('says who decides (manager may: %s)', async (managerApproves, who) => {
    const [viewer] = context().tiers;
    await renderPage(
      fakeApi({
        getContext: async () =>
          context({}, { tiers: [{ ...viewer, managerApproves }] }),
        getMe: async () => me({ requests: [accessRequest()] }),
      }),
    );
    expect(screen.getByRole('listitem')).toHaveTextContent(
      `Who decides:${who}`,
    );
  });

  it('does not offer a seat again while its removal is pending, and names it', async () => {
    await renderPage(
      fakeApi({
        getMe: async () =>
          me({
            seats: [seat],
            requests: [
              accessRequest({ requestType: 'revoke', status: 'approved' }),
            ],
          }),
      }),
    );
    expect(
      screen.queryByRole('button', { name: /^Give up this seat/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Removal of a seat')).toBeInTheDocument();
  });

  it('keeps the answer of the rules to the group chosen, and says when it cannot be read', async () => {
    const previewRequest = jest.fn(async () => {
      throw new LookerApiError('UPSTREAM_UNAVAILABLE', 'Down', 503);
    });
    const createRequest = jest.fn();
    await renderPage(
      fakeApi({
        getContext: async () => context({}, { minJustificationLength: 10 }),
        previewRequest,
        createRequest,
      }),
    );
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    expect(
      await screen.findByText(/answer of the rules could not be read/),
    ).toBeInTheDocument();
    await userEvent.type(
      screen.getByRole('textbox', { name: /Why you need/ }),
      'short',
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Send the request' }),
    );
    expect(createRequest).not.toHaveBeenCalled();
    await choose(/Environment/, 'Development');
  });

  it('names the field the server refused', async () => {
    await renderPage(
      fakeApi({
        previewRequest: async () => ({ outcome: 'provision' }),
        createRequest: async () => {
          throw new LookerApiError('INVALID_REQUEST', 'Invalid request', 400, [
            { path: 'ticketRef', message: 'Too long' },
          ]);
        },
      }),
    );
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    await userEvent.type(
      screen.getByRole('textbox', { name: /Why you need/ }),
      'Dashboards',
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Send the request' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'ticketRef: Too long',
    );
  });

  it('shows no answer of the rules for another group than the one chosen', async () => {
    const other = {
      ...groups[0],
      id: 'dev:beta-viewers@example.com',
      domain: 'domain-beta',
      groupEmail: 'beta-viewers@example.com',
    };
    await renderPage(
      fakeApi({
        listGroups: async () => [...groups, other],
        previewRequest: jest.fn(async (id: string) =>
          id === VIEW
            ? { outcome: 'provision' as const }
            : new Promise<never>(() => {}),
        ),
      }),
    );
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    await screen.findByText(/you would get access right away/i);
    await choose(/Team and tier/, 'domain-beta · Viewer');
    expect(
      screen.queryByText(/you would get access right away/i),
    ).not.toBeInTheDocument();
  });

  it('takes the last failure away while the action is tried again', async () => {
    const withdrawRequest = jest
      .fn()
      .mockRejectedValueOnce(
        new LookerApiError('UPSTREAM_UNAVAILABLE', 'Down', 503),
      )
      .mockReturnValue(new Promise(() => {}));
    await renderPage(
      fakeApi({
        getMe: async () => me({ requests: [accessRequest()] }),
        withdrawRequest,
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Withdraw the request for ${LABEL}` }),
    );
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Withdraw' });
    await userEvent.click(confirm);
    await within(dialog).findByRole('alert');
    await userEvent.click(confirm);
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    [
      { activity: 'read', lastLoginAt: '2026-12-20T08:00:00.000Z' },
      'Last activity:2026-12-20',
    ],
    [
      {
        activity: 'read',
        lastLoginAt: '2026-12-01T08:00:00.000Z',
        lastQueryAt: '2026-12-21T08:00:00.000Z',
      },
      'Last activity:2026-12-21',
    ],
    [{ activity: 'read' }, 'Last activity:None known'],
    [
      { activity: 'read', lastQueryOlderThanHistory: true },
      'Last activity:Older than the history',
    ],
    [
      {
        activity: 'old',
        activityLabel: 'old, last read on 2026-12-01',
        lastLoginAt: '2026-11-30T08:00:00.000Z',
      },
      'Last activity:2026-11-30 (old, last read on 2026-12-01)',
    ],
    [{ activity: 'not_read' }, 'Last activity:Not read'],
  ])('says what is known of the activity: %o', async (read, words) => {
    await renderPage(
      fakeApi({ getMe: async () => me({ seats: [{ ...seat, ...read }] }) }),
    );
    expect(screen.getByRole('listitem')).toHaveTextContent(words);
  });

  const send = async (status: string, extra: object = {}) => {
    await renderPage(
      fakeApi({
        previewRequest: async () => ({ outcome: 'provision' }),
        createRequest: async () =>
          accessRequest({ status: status as any, ...extra }),
      }),
    );
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    await userEvent.type(
      screen.getByRole('textbox', { name: /Why you need/ }),
      'Dashboards',
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Send the request' }),
    );
  };

  it.each([
    ['provisioned', {}, 'Sent: access given. See "My seats".'],
    [
      'failed',
      { reason: 'TARGET_REFUSED' },
      'Sent, but the access could not be given: the request failed. Google Groups refused this account. See "Recently closed requests".',
    ],
    [
      'rejected',
      { reason: 'TARGET_INACTIVE' },
      'Sent, but the request was refused. The directory reports this account as inactive. See "Recently closed requests".',
    ],
    ['approved', {}, 'Sent. See "My open requests" for where it stands.'],
    [
      'pending_approval',
      {},
      'Sent. See "My open requests" for where it stands.',
    ],
    ['something_new', {}, 'Sent.'],
  ])(
    'says where a request that is %s at once is to be found',
    async (status, extra, text) => {
      await send(status, extra);
      const said = await screen.findByText(/^Sent/);
      expect(said.textContent).toBe(text);
      expect(said.closest('[data-status]')).toHaveAttribute(
        'data-status',
        status === 'failed' || status === 'rejected' ? 'warning' : 'success',
      );
    },
  );

  it('says nothing is applied for an environment in shadow mode, and only it', async () => {
    const [dev] = context().environments;
    await renderPage(
      fakeApi({
        getContext: async () =>
          context({}, { environments: [{ ...dev, shadowMode: true }] }),
        getMe: async () => me({ seats: [seat] }),
        previewRequest: async () => ({ outcome: 'provision' }),
        createRequest: async () => accessRequest({ status: 'approved' }),
      }),
    );
    await choose(/Environment/, 'Development');
    await choose(/Team and tier/, 'domain-alpha · Viewer');
    expect(
      await screen.findByText(/you would get access right away/i),
    ).toHaveTextContent('nothing is applied');
    await userEvent.click(
      screen.getByRole('button', { name: `Give up this seat: ${LABEL}` }),
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Shadow mode: nothing is applied');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Moved team');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Give up the seat' }),
    );
    expect(
      await screen.findByText(
        'Recorded. Shadow mode: nothing is applied, the seat stays.',
      ),
    ).toBeInTheDocument();
  });

  it("says where a removal waits, and lets no other account's removal hide a seat", async () => {
    await renderPage(
      fakeApi({
        getMe: async () =>
          me({
            seats: [seat],
            requests: [
              accessRequest({
                requestType: 'revoke',
                status: 'approved',
                targetEmail: 'user-002@example.com',
              }),
            ],
          }),
        createRequest: async () => accessRequest(),
      }),
    );
    expect(
      screen.queryByText('Its removal is waiting to be applied.'),
    ).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: `Give up this seat: ${LABEL}` }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Moved team');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Give up the seat' }),
    );
    expect(
      await screen.findByText(
        'Recorded. See "My open requests" until it is applied.',
      ),
    ).toBeInTheDocument();
  });

  it('says that the removal of a seat is waiting', async () => {
    await renderPage(
      fakeApi({
        getMe: async () =>
          me({
            seats: [seat],
            requests: [
              accessRequest({ requestType: 'revoke', status: 'approved' }),
            ],
          }),
      }),
    );
    expect(
      screen.getByText('Its removal is waiting to be applied.'),
    ).toBeInTheDocument();
  });

  it('cannot be left while the action is on its way', async () => {
    await renderPage(
      fakeApi({
        getMe: async () => me({ requests: [accessRequest()] }),
        withdrawRequest: () => new Promise(() => {}),
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Withdraw the request for ${LABEL}` }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Withdraw' }),
    );
    expect(
      within(dialog).getByRole('button', { name: 'Cancel' }),
    ).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('takes the later of the sign-in and the query, whichever it is', async () => {
    await renderPage(
      fakeApi({
        getMe: async () =>
          me({
            seats: [
              {
                ...seat,
                activity: 'read',
                lastLoginAt: '2026-12-21T08:00:00.000Z',
                lastQueryAt: '2026-12-01T08:00:00.000Z',
              } as any,
            ],
          }),
      }),
    );
    expect(screen.getByRole('listitem')).toHaveTextContent(
      'Last activity:2026-12-21',
    );
  });
});
