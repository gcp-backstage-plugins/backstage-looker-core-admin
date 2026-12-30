import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LookerApiError } from '../api';
import {
  accessRequest,
  context,
  fakeApi,
  groups,
  renderPage,
  violations,
} from '../__testUtils__/testData';
import { taken } from './ApprovalsPage';

const approver = () => context({ approve: true }, { decides: true });
const items = [
  {
    request: accessRequest({
      targetEmail: 'user-002@example.com',
      requesterEmail: 'user-002@example.com',
      justification: 'Monthly reports',
    }),
    group: { ...groups[0] },
    seats: { used: 5, cap: 5, tierUsed: 7 },
  },
];
const PATH = '/looker-core?view=approvals';
const WHO = 'user-002@example.com, Development · domain-alpha · Viewer';

const open = (calls: Parameters<typeof fakeApi>[0] = {}) =>
  renderPage(
    fakeApi({
      getContext: async () => approver(),
      listApprovals: async () => items,
      ...calls,
    }),
    PATH,
  );

jest.setTimeout(30_000);

describe('Approvals', () => {
  it('shows who asks, why, and the seats against the cap in words', async () => {
    await open();
    const item = screen.getByRole('listitem');
    expect(item).toHaveTextContent('For:user-002@example.com');
    expect(item).toHaveTextContent('Why:Monthly reports');
    expect(item).toHaveTextContent('Seats in this group:5 of 5, full');
    expect(item).toHaveTextContent('Seats of this tier:7, no cap');
    expect(await violations()).toEqual([]);
  });

  it('is not offered without the permission, or to who decides nothing', async () => {
    for (const ctx of [
      context({ approve: false }, { decides: true }),
      context({ approve: true }, { decides: false }),
    ]) {
      const listApprovals = jest.fn();
      const view = await open({
        getContext: async () => ctx,
        listApprovals,
      });
      expect(
        screen.queryByRole('link', { name: 'Approvals' }),
      ).not.toBeInTheDocument();
      expect(listApprovals).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it('approves after a confirmation and says what happened', async () => {
    const approveRequest = jest.fn(async () =>
      accessRequest({ status: 'queued' }),
    );
    await open({ approveRequest });
    await userEvent.click(
      screen.getByRole('button', { name: `Approve: ${WHO}` }),
    );
    expect(approveRequest).not.toHaveBeenCalled();
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Approve',
      }),
    );
    expect(approveRequest).toHaveBeenCalledWith(items[0].request.id);
    expect(
      await screen.findByText(/joined the waiting list/),
    ).toBeInTheDocument();
  });

  it('rejects only with a reason', async () => {
    const rejectRequest = jest.fn(async () => accessRequest());
    await open({ rejectRequest });
    await userEvent.click(
      screen.getByRole('button', { name: `Reject: ${WHO}` }),
    );
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Reject' });
    await userEvent.click(confirm);
    expect(rejectRequest).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByRole('textbox'), 'Use the viewer');
    await userEvent.click(confirm);
    expect(rejectRequest).toHaveBeenCalledWith(
      items[0].request.id,
      'Use the viewer',
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
  });

  it('says why an approval was refused, and keeps the dialog', async () => {
    await open({
      approveRequest: async () => {
        throw new LookerApiError('TARGET_INACTIVE', 'Inactive', 409);
      },
    });
    await userEvent.click(
      screen.getByRole('button', { name: `Approve: ${WHO}` }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Approve' }),
    );
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'reports this account as inactive',
    );
  });

  it('says when nothing waits', async () => {
    await open({ listApprovals: async () => [] });
    expect(screen.getByText('Nothing to decide')).toBeInTheDocument();
  });

  const decide = async (name: 'Approve' | 'Reject') => {
    await userEvent.click(
      screen.getByRole('button', { name: `${name}: ${WHO}` }),
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name }),
    );
  };

  it.each([
    ['provisioned', 'Approved: access given.'],
    ['queued', 'joined the waiting list'],
    ['approved', 'The access is not applied yet.'],
    ['failed', 'the access could not be given'],
    ['rejected', 'Not approved: the request was refused.'],
  ])('says what an approval ending %s did', async (status, words) => {
    await open({ approveRequest: async () => accessRequest({ status }) });
    await decide('Approve');
    expect(
      await screen.findByText(words, { exact: false }),
    ).toBeInTheDocument();
    // The element itself: `body` holds every text of the page.
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('role', 'status'),
    );
    expect(document.activeElement).toHaveTextContent(words);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryAllByText(/access given/)).toHaveLength(
      status === 'provisioned' ? 1 : 0,
    );
  });

  it('says in shadow mode that nothing is applied', async () => {
    const [dev] = context().environments;
    await open({
      getContext: async () =>
        context(
          { approve: true },
          {
            decides: true,
            shadowMode: true,
            environments: [{ ...dev, shadowMode: true }],
          },
        ),
      approveRequest: async () => accessRequest({ status: 'provisioned' }),
    });
    await userEvent.click(
      screen.getByRole('button', { name: `Approve: ${WHO}` }),
    );
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Shadow mode: nothing is applied',
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Approve',
      }),
    );
    expect(
      await screen.findByText(/Shadow mode: nothing is applied/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/access given/)).not.toBeInTheDocument();
  });

  it('reads the list again after a refusal, and moves the focus to it', async () => {
    const listApprovals = jest
      .fn()
      .mockResolvedValueOnce(items)
      .mockResolvedValue([]);
    await open({
      listApprovals,
      approveRequest: async () => {
        throw new LookerApiError('NOT_PENDING', 'Gone', 409);
      },
    });
    await decide('Approve');
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByRole('alert');
    expect(listApprovals).toHaveBeenCalledTimes(2);
    await userEvent.click(
      within(dialog).getAllByRole('button', { name: 'Close' })[1],
    );
    expect(screen.getByText('Nothing to decide')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
    expect(document.activeElement).toHaveTextContent(
      'Waiting for your decision',
    );
  });

  it('shows the ticket, and no seats of the tier when they are not given', async () => {
    await open({
      listApprovals: async () => [
        {
          ...items[0],
          request: { ...items[0].request, ticketRef: 'REF-12' },
          seats: { used: 1 },
        },
      ],
    });
    const item = screen.getByRole('listitem');
    expect(item).toHaveTextContent('Ticket:REF-12');
    expect(item).toHaveTextContent('Seats in this group:1, no cap');
    expect(item).not.toHaveTextContent('Seats of this tier');
  });

  it('keeps to one environment when asked', async () => {
    const [dev] = context().environments;
    await open({
      getContext: async () =>
        context(
          { approve: true },
          {
            decides: true,
            environments: [dev, { ...dev, id: 'prod', name: 'Production' }],
          },
        ),
    });
    await userEvent.click(
      screen.getByRole('button', { name: /Show environment/ }),
    );
    await userEvent.click(
      await screen.findByRole('option', { name: 'Production' }),
    );
    expect(screen.getByText('Nothing to decide')).toBeInTheDocument();
  });

  it('is offered to who manages the plugin, even deciding nothing by group', async () => {
    await open({
      getContext: async () =>
        context({ approve: true, manage: true }, { decides: false }),
    });
    expect(screen.getByRole('listitem')).toBeInTheDocument();
  });

  it('tells a manager which tiers are decided by a default approver', async () => {
    const [viewer] = context().tiers;
    await open({
      getContext: async () =>
        context(
          { approve: true },
          {
            decides: true,
            tiers: [
              {
                ...viewer,
                requiresApproval: true,
                managerApproves: false,
                displayName: 'Developer',
              },
            ],
          },
        ),
      listApprovals: async () => [],
    });
    expect(
      screen.getByText(/Developer: decided by a default approver/),
    ).toBeInTheDocument();
  });

  const failingAfter = () => {
    const read = jest.fn(async () => {
      if (read.mock.calls.length > 1) {
        throw new LookerApiError('UPSTREAM_UNAVAILABLE', 'Down', 503);
      }
      return items;
    });
    return read;
  };

  it('says that a rejection was recorded when the list cannot be read after it', async () => {
    await open({
      listApprovals: failingAfter(),
      rejectRequest: async () => accessRequest({ status: 'rejected' }),
    });
    await userEvent.click(
      screen.getByRole('button', { name: `Reject: ${WHO}` }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Use the viewer');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Reject' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'What is shown below was read earlier.',
    );
    expect(screen.getByRole('listitem')).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toHaveTextContent('Rejected.'),
    );
  });

  it('keeps the typed reason when the connection is lost while rejecting', async () => {
    const listApprovals = failingAfter();
    await open({
      listApprovals,
      rejectRequest: async () => {
        throw new LookerApiError('NETWORK', 'Could not be reached');
      },
    });
    await userEvent.click(
      screen.getByRole('button', { name: `Reject: ${WHO}` }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Use the viewer');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Reject' }),
    );
    await waitFor(() => expect(listApprovals).toHaveBeenCalledTimes(2));
    await within(dialog).findByRole('alert');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByRole('textbox')).toHaveValue('Use the viewer');
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  it('never says that access was given for a status it does not know', async () => {
    await open({
      approveRequest: async () => accessRequest({ status: 'on_hold' as any }),
    });
    await decide('Approve');
    expect(await screen.findByText('Approved.')).toBeInTheDocument();
    expect(screen.queryByText(/access given/)).not.toBeInTheDocument();
  });

  it('counts a cap of 0 as none', () => {
    expect(taken(2, 0)).toBe('2, no cap');
    expect(taken(5, 5)).toBe('5 of 5, full');
    expect(taken(4, 5)).toBe('4 of 5');
  });

  it('says in an environment in shadow mode that nothing is applied, queued or not', async () => {
    const [dev] = context().environments;
    await open({
      getContext: async () =>
        context(
          { approve: true },
          { decides: true, environments: [{ ...dev, shadowMode: true }] },
        ),
      approveRequest: async () => accessRequest({ status: 'queued' }),
    });
    await userEvent.click(
      screen.getByRole('button', { name: `Approve: ${WHO}` }),
    );
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Shadow mode: nothing is applied',
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Approve',
      }),
    );
    expect(
      await screen.findByText(
        'Approved: the group is full, the request joined the waiting list. Shadow mode: nothing is applied.',
      ),
    ).toBeInTheDocument();
  });

  it('names as closed to managers only a tier that takes an approval', async () => {
    const [viewer] = context().tiers;
    await open({
      getContext: async () =>
        context(
          { approve: true },
          {
            decides: true,
            tiers: [
              { ...viewer, requiresApproval: false, managerApproves: false },
            ],
          },
        ),
    });
    expect(
      screen.queryByText(/decided by a default approver/),
    ).not.toBeInTheDocument();
  });

  it.each([
    ['failed', 'warning'],
    ['provisioned', 'success'],
  ])('shows an approval ending %s as a %s', async (status, tone) => {
    await open({ approveRequest: async () => accessRequest({ status }) });
    await decide('Approve');
    const said = await screen.findByText(/^Approved/);
    expect(said.closest('[data-status]')).toHaveAttribute('data-status', tone);
  });

  it.each(['Approve', 'Reject'] as const)(
    'reads the list again after %s, so that what was decided leaves it',
    async name => {
      const listApprovals = jest
        .fn()
        .mockResolvedValueOnce(items)
        .mockResolvedValue([]);
      await open({
        listApprovals,
        approveRequest: async () => accessRequest({ status: 'provisioned' }),
        rejectRequest: async () => accessRequest({ status: 'rejected' }),
      });
      await userEvent.click(
        screen.getByRole('button', { name: `${name}: ${WHO}` }),
      );
      const dialog = screen.getByRole('dialog');
      if (name === 'Reject') {
        await userEvent.type(within(dialog).getByRole('textbox'), 'No');
      }
      await userEvent.click(within(dialog).getByRole('button', { name }));
      expect(await screen.findByText('Nothing to decide')).toBeInTheDocument();
      expect(screen.getByText(/Come back here/)).toBeInTheDocument();
      expect(screen.queryByText(/announced/)).not.toBeInTheDocument();
    },
  );
});
