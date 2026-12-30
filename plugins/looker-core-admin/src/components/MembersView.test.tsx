import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LookerApiError } from '../api';
import {
  context,
  fakeApi,
  renderPage,
  VIEW,
  violations,
} from '../__testUtils__/testData';

jest.setTimeout(30_000);

const figures = { id: VIEW, cap: 1, held: 0, toImport: 2, over: 1 };
const preview = (
  emails = ['user-002@example.com', 'user-003@example.com'],
) => ({
  digest: 'a'.repeat(64),
  members: emails.map(email => ({ groupId: VIEW, email })),
  leftOut: [
    {
      groupId: VIEW,
      email: 'robot@example.com',
      reason: 'service_account' as const,
    },
  ],
  alreadySeated: 4,
  unreadGroups: [],
  severalGroups: [],
  groups: [figures],
  tiers: [{ ...figures, id: 'viewer', cap: null, over: 0 }],
});

const open = (calls: Parameters<typeof fakeApi>[0], manage = true) =>
  renderPage(
    fakeApi({
      getContext: async () => context({ manage, readAdmin: true }),
      listDrift: async () => [],
      listJobs: async () => [],
      ...calls,
    }),
    '/looker-core?view=admin&section=members',
  );

const prepared = (emails?: string[]) => ({
  state: 'prepared' as const,
  id: 'run-1',
  preview: preview(emails),
});

describe('taking over who already has access (#112)', () => {
  it('shows the list against the caps, and imports the one read once confirmed', async () => {
    const adopt = jest.fn(async () => ({ id: 'run-2' }));
    const getAdoption = jest
      .fn()
      .mockResolvedValueOnce(prepared())
      .mockResolvedValue({
        state: 'done',
        imported: 1,
        by: 'admin@example.com',
      });
    await open({ getAdoption, adopt });
    const list = await screen.findByRole('grid', {
      name: 'To be given a seat',
    });
    expect(list).toHaveTextContent('user-002@example.com');
    expect(
      screen.getByRole('grid', { name: 'Given no seat' }),
    ).toHaveTextContent('Service account');
    expect(screen.getByText(/keep their access in Google/)).toBeInTheDocument();
    expect(
      screen.getByRole('grid', { name: 'Against the caps' }),
    ).toHaveTextContent('domain-alpha');
    expect(await violations()).toEqual([]);
    await userEvent.type(
      screen.getByRole('textbox', { name: /Accounts to leave out/ }),
      'user-003@example.com typo@example.com',
    );
    expect(
      screen.getByText('On nobody of the list: typo@example.com.'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Give 1 seat' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('1 limit will be passed');
    expect(dialog).toHaveTextContent('Nothing is changed in Google');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Give the seats' }),
    );
    expect(adopt).toHaveBeenCalledWith({
      digest: 'a'.repeat(64),
      exclude: ['user-003@example.com', 'typo@example.com'],
    });
    expect(
      await screen.findByText('1 seat recorded by admin@example.com.'),
    ).toBeInTheDocument();
  });

  it('lets the whole of a long list be read and searched', async () => {
    const many = Array.from(
      { length: 450 },
      (_, n) => `member-${String(n).padStart(3, '0')}@example.com`,
    );
    await open({ getAdoption: async () => prepared(many) });
    const grid = await screen.findByRole('grid', {
      name: 'To be given a seat',
    });
    expect(screen.getByText('1 to 50 of 450')).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: 'Next page: To be given a seat' }),
    );
    expect(screen.getByText('51 to 100 of 450')).toBeInTheDocument();
    await userEvent.type(
      screen.getByRole('textbox', { name: /Search in: To be given a seat/ }),
      'member-449',
    );
    expect(grid).toHaveTextContent('member-449@example.com');
    expect(screen.getByText('1 to 1 of 1')).toBeInTheDocument();
  });

  it('starts the reading and follows it until the list is there', async () => {
    const prepareAdoption = jest.fn(async () => ({ id: 'run-1' }));
    const getAdoption = jest
      .fn()
      .mockResolvedValueOnce({ state: 'none' })
      .mockResolvedValueOnce({ state: 'running' })
      .mockRejectedValueOnce(new LookerApiError('NETWORK', 'Cut'))
      .mockResolvedValue(prepared());
    await open({ getAdoption, prepareAdoption });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Read who has no seat' }),
    );
    expect(prepareAdoption).toHaveBeenCalled();
    expect(screen.getByText(/This can take a few minutes/)).toBeInTheDocument();
    expect(
      await screen.findByRole(
        'grid',
        { name: 'To be given a seat' },
        { timeout: 10_000 },
      ),
    ).toBeInTheDocument();
  });

  it('says when another administrator imported first', async () => {
    const getAdoption = jest
      .fn()
      .mockResolvedValueOnce(prepared())
      .mockResolvedValue({
        state: 'done',
        imported: 2,
        by: 'other@example.com',
      });
    await open({
      getAdoption,
      adopt: async () => {
        throw new LookerApiError('ALREADY_IMPORTED', 'Imported', 409);
      },
    });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Give 2 seats' }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Give the seats' }),
    );
    await waitFor(() =>
      expect(dialog).toHaveTextContent('Another administrator imported'),
    );
    await userEvent.click(within(dialog).getByText('Close'));
    expect(
      await screen.findByText('2 seats recorded by other@example.com.'),
    ).toBeInTheDocument();
  });

  it('undoes an import, saying what the waiting list may do, and what was kept', async () => {
    const undoAdoption = jest.fn(async () => ({
      removed: 3,
      kept: [{ email: 'user-002@example.com' }],
    }));
    await open({ getAdoption: async () => ({ state: 'none' }), undoAdoption });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Undo the import' }),
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('the waiting list may be served');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Undo the import' }),
    );
    expect(undoAdoption).toHaveBeenCalled();
    expect(
      await screen.findByText(
        '3 imported seats forgotten. Kept, warned or with a request open: user-002@example.com.',
      ),
    ).toBeInTheDocument();
  });

  it('is offered only to who manages the plugin', async () => {
    await open({}, false);
    await screen.findByRole('navigation', { name: 'Administration pages' });
    expect(
      screen.queryByRole('link', { name: 'Existing members' }),
    ).not.toBeInTheDocument();
  });
});
