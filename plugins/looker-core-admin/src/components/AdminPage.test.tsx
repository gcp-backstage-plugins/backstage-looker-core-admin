import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LookerApiError } from '../api';
import {
  accessRequest,
  context,
  fakeApi,
  renderPage,
  VIEW,
  violations,
} from '../__testUtils__/testData';
import { runLines } from './RunResult';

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

jest.setTimeout(30_000);

const run = (extra: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-00000000000a',
  job: 'looker-sync',
  trigger: 'schedule',
  startedAt: '2026-12-26T03:00:00.000Z',
  finishedAt: '2026-12-26T03:01:00.000Z',
  outcome: 'succeeded',
  summary: {
    retried: 1,
    promoted: 2,
    departed: 3,
    notReached: ['prod'],
    environments: [
      {
        env: 'dev',
        groups: { read: 3, notRead: 1 },
        users: 'read',
        roles: 'read',
        activity: 'not_read',
        cut: false,
        findings: { opened: 4, resolved: 5 },
      },
    ],
    offboarding: { enabled: true, removalsFiled: 6 },
  },
  ...extra,
});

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
    // There is no list of the warned seats on the page: where their dates are is said.
    expect(screen.getByText(/CSV export gives/)).toBeInTheDocument();
    expect(await violations()).toEqual([]);
  });

  it('names the groups whose cap is below the seats held', async () => {
    await open('seats', {
      ...seats,
      getSummary: async () => ({
        ...summary,
        overCap: [{ scope: 'group' as const, id: VIEW, held: 10, cap: 5 }],
      }),
    });
    expect(screen.getByText(/limit is below the seats held/)).toHaveTextContent(
      'domain-alpha · Viewer (10 seats held, limit 5)',
    );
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
    const getJob = jest.fn(async () => run({ id: 'j', trigger: 'manual' }));
    await open('requests', {
      getJob,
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
    expect(getJob).toHaveBeenCalledWith('j');
    const result = await screen.findByRole('list', {
      name: 'Result of the run',
    });
    expect(result).toHaveTextContent(
      'Retried 1 approved request, served 2 from the waiting list.',
    );
    expect(result).toHaveTextContent('Development: 1 group not read');
    expect(result).toHaveTextContent('Development: activity not read');
    expect(result).toHaveTextContent('prod: not reached');
    expect(result).toHaveTextContent('3 accounts gone from the directory');
    expect(result).toHaveTextContent('6 removals filed');
    expect(
      screen.getByText(/takes back the seats of the accounts gone/),
    ).toBeInTheDocument();
  });

  it('says why departed accounts still hold their seats', () => {
    const lines = runLines(
      run({
        summary: {
          environments: [{ env: 'dev', seats: { awaitingSecondReading: 2 } }],
          offboarding: {
            enabled: true,
            removalsFiled: 0,
            skipped: 'directory_in_error',
          },
        },
      }),
      context(),
    );
    expect(lines).toContain(
      'No removal filed: the directory did not confirm too many accounts.',
    );
    expect(lines).toContain(
      '2 accounts read as gone for the first time: removed if the next read says so again.',
    );
  });

  it('says that an empty drift list proves nothing before anything was read', async () => {
    await open('drift', {
      listDrift: async () => [],
      listJobs: async () => [],
    });
    expect(screen.getByText(/does not mean there is none/)).toBeInTheDocument();
    expect(screen.getByText('No finding recorded')).toBeInTheDocument();
  });

  it('says when drift was last read and what was not', async () => {
    await open('drift', {
      listDrift: async () => [
        {
          id: 1,
          env: 'dev',
          type: 'departed_user',
          subjectEmail: 'user-002@example.com',
          details: {},
          firstSeenAt: '2026-12-20T03:00:00.000Z',
          lastSeenAt: '2026-12-26T03:00:00.000Z',
        },
      ],
      listJobs: async () => [run({ job: 'other', outcome: 'failed' }), run()],
    });
    expect(
      screen.getByText(/Last read: 2026-12-26 03:01 UTC, succeeded/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('list', { name: 'Result of the run' }),
    ).toHaveTextContent('Development: activity not read');
    expect(screen.getByRole('grid')).toHaveTextContent(
      'Account gone from the directory, still holding a seat',
    );
    expect(screen.queryByText(/Not automatic/)).not.toBeInTheDocument();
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

  const unread = {
    ...row('total', 7),
    idleOver30: 0,
    activityNotRead: 7,
    monthlyCost: 330.2,
    annualCost: 3962.4,
    unpricedSeats: 2,
  };
  const partly = {
    ...row('domain-beta', 4),
    idleOver30: 1,
    activityNotRead: 1,
    activityOld: 1,
    oldestReadAt: '2026-12-01T03:00:00.000Z',
  };
  const figures = {
    ...summary,
    totals: unread,
    byDomain: [{ ...unread, key: 'domain-alpha' }, partly],
    byEnvironment: [row('dev', 5)],
    unseatedMembers: {
      count: 2,
      monthlyCost: 60,
      annualCost: 720,
      unpriced: 0,
      readAt: '2026-12-26T03:00:00.000Z',
    },
  };

  it('never gives what was not read as zero, nor a total as whole when seats are not priced', async () => {
    let exported = '';
    const RealBlob = window.Blob;
    jest.spyOn(window, 'Blob').mockImplementation((parts, options) => {
      exported = String(parts![0]);
      return new RealBlob(parts, options);
    });
    URL.createObjectURL = () => 'blob:x';
    URL.revokeObjectURL = () => {};
    jest
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    await open('seats', {
      ...seats,
      getSummary: async () => figures,
      getContext: async () => context(admin, { currency: 'EUR' }),
    });
    const [alpha, beta] = within(screen.getByRole('grid', { name: 'By team' }))
      .getAllByRole('row')
      .slice(1);
    expect(alpha).toHaveTextContent('Not read');
    expect(alpha).toHaveTextContent('330.2 EUR (2 seats not priced)');
    expect(beta).toHaveTextContent('1 (2 not read or old)');
    expect(screen.getByRole('region', { name: 'Seats' })).toHaveTextContent(
      'Cost a month: 330.2 EUR (2 seats not priced)',
    );
    expect(
      screen.getByRole('region', { name: 'Members without a seat' }),
    ).toHaveTextContent('2');
    expect(
      screen.getByRole('grid', { name: 'By environment' }),
    ).toHaveTextContent('Development');
    await userEvent.click(
      screen.getByRole('button', { name: 'Export this summary (JSON)' }),
    );
    const json = JSON.parse(exported);
    expect(json.currency).toBe('EUR');
    expect(json.totals).toMatchObject({
      idleOver30: 'not read',
      idleOver60: 'not read',
    });
    expect(json.byDomain[1].idleOver30).toBe(1);
  });

  it('pages the audit log, filters it and reads it again, whatever order the entries come in', async () => {
    const entry = (id: number) => ({
      id,
      occurredAt: '2026-12-01T10:00:00.000Z',
      actor: `user-01${id % 10}@example.com`,
      action: 'looker.request.approve',
      target: 'user-002@example.com',
      dryRun: false,
    });
    const answers = [
      [entry(3), entry(2), entry(1)],
      [entry(1), entry(3)],
      [entry(3), entry(1)],
      [entry(2), entry(3), entry(1)],
    ];
    let read = 0;
    const searchAudit = jest.fn(async () => ({
      total: 120,
      items: answers[Math.min(read++, 3)],
    }));
    await open('audit', { searchAudit });
    const newer = () => screen.getByRole('button', { name: 'Newer' });
    expect(newer()).toBeDisabled();
    await userEvent.type(
      screen.getByRole('textbox', { name: /^Actor/ }),
      ' user-001@example.com {Enter}',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Older' }));
    expect(searchAudit).toHaveBeenLastCalledWith({
      limit: 50,
      offset: 50,
      actor: 'user-001@example.com',
    });
    expect(screen.getByText(/showing 51 to 52/)).toBeInTheDocument();
    await userEvent.click(newer());
    expect(searchAudit).toHaveBeenLastCalledWith({
      limit: 50,
      offset: 0,
      actor: 'user-001@example.com',
    });
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.getByText(/showing 1 to 3/)).toBeInTheDocument();
    expect(screen.getAllByText('user-002@example.com')).toHaveLength(3);
  });

  it('keeps cancel and run now for who manages', async () => {
    await open(
      'requests',
      {
        listAllRequests: async () => [
          accessRequest({ id: 'a', status: 'approved' }),
        ],
      },
      { readAdmin: true, readRequests: true },
    );
    expect(screen.getByRole('listitem')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /^Cancel the request/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Run now' }),
    ).not.toBeInTheDocument();
  });

  it('says why a run could not start, and reads the list again after a refused cancellation', async () => {
    const listAllRequests = jest
      .fn()
      .mockResolvedValueOnce([accessRequest({ id: 'a', status: 'approved' })])
      .mockResolvedValue([]);
    await open('requests', {
      listAllRequests,
      runSync: async () => {
        throw new LookerApiError('UPSTREAM_UNAVAILABLE', 'Down', 503);
      },
      cancelRequest: async () => {
        throw new LookerApiError('NOT_CANCELLABLE', 'Applied', 409);
      },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'UPSTREAM_UNAVAILABLE',
    );
    await userEvent.click(
      screen.getByRole('button', { name: /^Cancel the request:/ }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Left');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel the request' }),
    );
    await within(dialog).findByRole('alert');
    expect(listAllRequests).toHaveBeenCalledTimes(2);
    await userEvent.click(
      within(dialog).getAllByRole('button', { name: 'Close' })[1],
    );
    expect(
      screen.getByText('Nothing is waiting to be applied.'),
    ).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
  });

  it('waits for a run to end, then reads the waiting requests again', async () => {
    const listAllRequests = jest.fn(async () => []);
    const getJob = jest
      .fn()
      .mockResolvedValueOnce(run({ outcome: 'running' }))
      .mockResolvedValue(run({ outcome: 'failed' }));
    await open('requests', {
      listAllRequests,
      runSync: async () => ({ jobRunId: 'j' }),
      getJob,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(
      await screen.findByText('Run finished: failed.', {}, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(getJob).toHaveBeenCalledTimes(2);
    expect(listAllRequests).toHaveBeenCalledTimes(2);
  });

  it('says no price of seats that do not exist', async () => {
    await open('seats', {
      ...seats,
      getSummary: async () => ({
        ...summary,
        byTier: [
          {
            ...row('viewer', 0),
            monthlyCost: null,
            licenceTier: 'viewer',
            cap: null,
            utilisation: null,
          },
        ],
        unseatedMembers: {
          count: 0,
          monthlyCost: null,
          annualCost: null,
          unpriced: 0,
          readAt: null,
        },
      }),
    });
    expect(screen.queryByText(/Not priced/)).not.toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: 'Members without a seat' }),
    ).toHaveTextContent('None recorded');
  });

  const thenLost = <T,>(value: T) => {
    const read = jest.fn(async () => {
      if (read.mock.calls.length > 1) {
        throw new LookerApiError('NETWORK', 'Could not be reached');
      }
      return value;
    });
    return read;
  };
  const unapplied = [accessRequest({ id: 'a', status: 'approved' })];

  it('says that a request was cancelled when the list cannot be read after it', async () => {
    await open('requests', {
      listAllRequests: thenLost(unapplied),
      cancelRequest: async () => accessRequest({ status: 'rejected' }),
    });
    await userEvent.click(
      screen.getByRole('button', { name: /^Cancel the request:/ }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Left');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel the request' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('read earlier');
    expect(screen.getByRole('listitem')).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toHaveTextContent('Request cancelled.'),
    );
  });

  it('keeps what a run did when the list cannot be read after it', async () => {
    await open('requests', {
      listAllRequests: thenLost(unapplied),
      runSync: async () => ({ jobRunId: 'j' }),
      getJob: async () => run(),
    });
    screen.getByRole('button', { name: 'Run now' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('read earlier');
    expect(screen.getByText('Run finished: succeeded.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run now' })).toHaveFocus();
  });

  it.each(['Older', 'Newer'])(
    'keeps the focus on the entries when another page is asked: %s',
    async name => {
      let lost = false;
      const searchAudit = jest.fn(async () => {
        if (lost) throw new LookerApiError('NETWORK', 'Could not be reached');
        return {
          total: 120,
          items: [
            {
              id: 1,
              occurredAt: '2026-12-01T10:00:00.000Z',
              actor: 'user-001@example.com',
              action: 'looker.request.approve',
              target: 'user-002@example.com',
              dryRun: false,
            },
          ],
        };
      });
      await open('audit', { searchAudit });
      if (name === 'Newer') {
        await userEvent.click(screen.getByRole('button', { name: 'Older' }));
      }
      lost = true;
      screen.getByRole('button', { name }).focus();
      await userEvent.keyboard('{Enter}');
      await screen.findByRole('alert');
      // The element itself: `body` holds every text of the page.
      await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
      expect(document.activeElement).toHaveTextContent('Entries');
    },
  );
});
