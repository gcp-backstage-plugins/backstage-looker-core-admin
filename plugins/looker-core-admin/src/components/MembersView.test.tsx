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

describe('taking over who already has access (#112)', () => {
  it('shows the list against the caps, and imports the one read once confirmed', async () => {
    const adopt = jest.fn(async () => ({ imported: 1, groups: [], tiers: [] }));
    await open({ previewAdoption: async () => preview(), adopt });
    const list = await screen.findByRole('grid', {
      name: 'To be given a seat',
    });
    expect(list).toHaveTextContent('user-002@example.com');
    expect(
      screen.getByRole('grid', { name: 'Given no seat' }),
    ).toHaveTextContent('Service account');
    expect(
      screen.getByRole('grid', { name: 'Against the caps' }),
    ).toHaveTextContent('domain-alpha');
    expect(await violations()).toEqual([]);
    await userEvent.type(
      screen.getByRole('textbox', { name: /Accounts to leave out/ }),
      'user-003@example.com',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Give 1 seat' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Nothing is changed in Google');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Give the seats' }),
    );
    expect(adopt).toHaveBeenCalledWith({
      digest: 'a'.repeat(64),
      exclude: ['user-003@example.com'],
    });
    expect(await screen.findByText('1 seat recorded.')).toBeInTheDocument();
  });

  it('reads the list again when it changed, and imports nothing', async () => {
    const previewAdoption = jest
      .fn()
      .mockResolvedValueOnce(preview())
      .mockResolvedValue(preview(['user-005@example.com']));
    await open({
      previewAdoption,
      adopt: async () => {
        throw new LookerApiError('LIST_CHANGED', 'Changed', 409);
      },
    });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Give 2 seats' }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Give the seats' }),
    );
    expect(dialog).toHaveTextContent('The list changed');
    await userEvent.click(within(dialog).getByText('Close'));
    await waitFor(() =>
      expect(
        screen.getByRole('grid', { name: 'To be given a seat' }),
      ).toHaveTextContent('user-005@example.com'),
    );
  });

  it('undoes an import, and says what was kept', async () => {
    const undoAdoption = jest.fn(async () => ({
      removed: 3,
      kept: [
        {
          groupId: VIEW,
          email: 'user-002@example.com',
          reason: 'warned' as const,
        },
      ],
    }));
    await open({ previewAdoption: async () => preview([]), undoAdoption });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Undo the import' }),
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Undo the import',
      }),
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
