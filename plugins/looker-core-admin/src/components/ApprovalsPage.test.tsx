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
});
