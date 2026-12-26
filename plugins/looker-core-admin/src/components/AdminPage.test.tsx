import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  accessRequest,
  context,
  fakeApi,
  renderPage,
  violations,
} from '../__testUtils__/testData';

const row = (key: string, seats: number) => ({
  key,
  seats,
  idleOver30: 0,
  idleOver60: 0,
  monthlyCost: seats * 30,
  annualCost: seats * 360,
  unpricedSeats: 0,
});
const summary = {
  byTier: [
    { ...row('viewer', 5), licenceTier: 'viewer', cap: 5, utilisation: 1 },
  ],
  byDomain: [row('domain-alpha', 5)],
  byCostCenter: [row('cc-1', 5)],
  totals: row('total', 5),
};
const admin = {
  report: true,
  readAdmin: true,
  manage: true,
};

const open = (
  section: string,
  calls: Parameters<typeof fakeApi>[0] = {},
  permissions: Parameters<typeof context>[0] = admin,
) =>
  renderPage(
    fakeApi({ getContext: async () => context(permissions), ...calls }),
    `/looker-core?view=admin&section=${section}`,
  );

const seats = {
  getSummary: async () => summary,
  exportUrl: async () => 'http://backend.test/v1/reporting/export.csv',
};

describe('Administration', () => {
  it('shows the seats against the caps and the cost by team', async () => {
    await open('seats', seats);
    expect(
      screen.getByRole('region', { name: 'Viewer seats' }),
    ).toHaveTextContent('5 of 5');
    expect(
      screen.getByRole('region', { name: 'Viewer seats' }),
    ).toHaveTextContent('Full');
    const table = screen.getByRole('grid', { name: 'By team' });
    expect(within(table).getByRole('rowheader')).toHaveTextContent(
      'domain-alpha',
    );
    expect(
      screen.getByRole('button', { name: 'Export the seats (CSV)' }),
    ).toBeInTheDocument();
    expect(await violations()).toEqual([]);
  });

  it.each([
    [{ report: true }, ['Seats and cost']],
    [{ readAdmin: true }, ['Waiting requests', 'Drift', 'Audit log']],
  ])(
    'offers the parts the permissions %o allow',
    async (permissions, names) => {
      await open(
        'none',
        {
          ...seats,
          listAllRequests: async () => [],
          listDrift: async () => [],
        },
        permissions,
      );
      const nav = screen.getByRole('navigation', {
        name: 'Administration pages',
      });
      expect(
        within(nav)
          .getAllByRole('link')
          .map(a => a.textContent),
      ).toEqual(names);
    },
  );

  it('cancels an approved request with a reason, never a removal, and runs now', async () => {
    const cancelRequest = jest.fn(async () => accessRequest());
    const runSync = jest.fn(async () => ({ jobRunId: 'j' }));
    await open('requests', {
      listAllRequests: async () => [
        accessRequest({ id: 'a', status: 'approved' }),
        accessRequest({
          id: 'b',
          status: 'approved',
          requestType: 'revoke',
        }),
        accessRequest({ id: 'c', status: 'queued' }),
      ],
      cancelRequest,
      runSync,
    });
    expect(
      screen.getByRole('region', { name: 'Approved, not applied' }),
    ).toHaveTextContent('2');
    const buttons = screen.getAllByRole('button', {
      name: /^Cancel the request:/,
    });
    expect(buttons).toHaveLength(1);
    await userEvent.click(buttons[0]);
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Left the team');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel the request' }),
    );
    expect(cancelRequest).toHaveBeenCalledWith('a', 'Left the team');
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(runSync).toHaveBeenCalled();
    expect(await screen.findByText(/^Started/)).toBeInTheDocument();
  });

  it('says that an empty drift list proves nothing', async () => {
    await open('drift', { listDrift: async () => [] });
    expect(screen.getByText(/does not mean there is none/)).toBeInTheDocument();
    expect(screen.getByText('No finding recorded')).toBeInTheDocument();
  });

  it('searches the audit log with the addresses in the call, not in the address of the page', async () => {
    const searchAudit = jest.fn(async () => ({
      total: 1,
      items: [
        {
          id: 1,
          occurredAt: '2026-12-01T10:00:00.000Z',
          actor: 'approver@example.com',
          action: 'looker.request.approve',
          target: 'user-002@example.com',
          dryRun: false,
        },
      ],
    }));
    await open('audit', { searchAudit });
    expect(screen.getByText(/1 entry, showing 1 to 1/)).toBeInTheDocument();
    await userEvent.type(
      screen.getByRole('textbox', { name: /Account concerned/ }),
      'user-002@example.com',
    );
    await userEvent.type(
      screen.getByRole('textbox', { name: /^From/ }),
      '2026-12-01{Enter}',
    );
    expect(searchAudit).toHaveBeenLastCalledWith({
      limit: 50,
      target: 'user-002@example.com',
      from: '2026-12-01T00:00:00.000Z',
    });
    expect(window.location.href).not.toContain('user-002');
  });
});
