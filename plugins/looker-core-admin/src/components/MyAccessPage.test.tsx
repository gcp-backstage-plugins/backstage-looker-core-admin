import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LookerApiError } from '../api';
import {
  accessRequest,
  context,
  fakeApi,
  me,
  renderPage,
  VIEW,
  violations,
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

describe('My access', () => {
  it('shows my seats with their link and says what is not read yet', async () => {
    await renderPage(fakeApi({ getMe: async () => me({ seats: [seat] }) }));
    const item = screen.getByRole('heading', { name: LABEL }).closest('li')!;
    expect(item).toHaveTextContent('Since:2026-11-02');
    expect(item).toHaveTextContent('Last activity:Not read yet');
    expect(
      within(item).getByRole('link', { name: `Open Looker for ${LABEL}` }),
    ).toHaveAttribute('href', 'https://looker-dev.example.com');
    expect(screen.getByText(/Not automatic yet/)).toBeInTheDocument();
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
                status: 'rejected',
                reason: 'WITHDRAWN',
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
      await screen.findByText(/you would be number 2 in the waiting list/),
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
      await screen.findByText(/you are in the waiting list, number 2/),
    ).toBeInTheDocument();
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
        new LookerApiError('NOT_PENDING', 'The request is approved', 409),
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
      'not waiting any more',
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
});
