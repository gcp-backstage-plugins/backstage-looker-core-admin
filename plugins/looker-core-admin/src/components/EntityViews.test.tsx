import type { Entity } from '@backstage/catalog-model';
import { EntityProvider } from '@backstage/plugin-catalog-react';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { lookerApiRef, LookerApiError, type LookerApi } from '../api';
import { isLookerEntity, teamOf } from '../entity';
import {
  accessRequest,
  context,
  fakeApi,
  noEmail,
  VIEW,
  violations,
} from '../__testUtils__/testData';
import { EntityLookerCoreCard, EntityLookerCoreContent } from './EntityViews';

const entity: Entity = {
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'Group',
  metadata: {
    name: 'team-alpha',
    annotations: { 'looker-core.io/domain': 'domain-alpha' },
  },
};
const group = {
  id: VIEW,
  env: 'dev',
  domain: 'domain-alpha',
  roleTier: 'viewer',
  groupEmail: 'alpha-viewers@example.com',
  seats: 2,
  seatCap: 2,
  idleOver30: 0,
  monthlyCost: 60,
  canReplace: true,
  members: [
    {
      userEmail: 'user-002@example.com',
      provisionedAt: '2026-11-02T09:00:00.000Z',
    },
  ],
};
const show = (element: JSX.Element, calls: Partial<LookerApi>) =>
  renderInTestApp(
    <TestApiProvider apis={[[lookerApiRef, fakeApi(calls)]]}>
      <EntityProvider entity={entity}>{element}</EntityProvider>
    </TestApiProvider>,
  );
const team = async () => ({ groups: [group], hidden: 0 });

jest.setTimeout(30_000);

describe('the team of a catalog entity', () => {
  it('is named by its annotations, and only then', () => {
    expect(teamOf(entity)).toEqual({
      entityRef: 'group:default/team-alpha',
      domain: 'domain-alpha',
    });
    expect(
      teamOf({
        ...entity,
        metadata: {
          name: 'a',
          annotations: {
            'looker-core.io/managed-groups': 'a@example.com, b@example.com',
          },
        },
      })?.groupEmails,
    ).toEqual(['a@example.com', 'b@example.com']);
    expect(isLookerEntity({ ...entity, metadata: { name: 'a' } })).toBe(false);
  });

  it('shows the figures on the card', async () => {
    const getTeamSeats = jest.fn(team);
    await show(<EntityLookerCoreCard />, { getTeamSeats });
    expect(screen.getByText(/2 of 2 seats, full/)).toHaveTextContent(
      'cost a month: 60',
    );
    expect(screen.queryByText('user-002@example.com')).not.toBeInTheDocument();
    expect(getTeamSeats).toHaveBeenCalledWith(teamOf(entity));
  });

  it('says when the seats are not for this user', async () => {
    await show(<EntityLookerCoreCard />, {
      getTeamSeats: async () => ({ groups: [], hidden: 2 }),
    });
    expect(
      screen.getByText("You have no access to this team's seats"),
    ).toBeInTheDocument();
  });

  it('lets the manager replace a member, with a reason', async () => {
    const replaceMember = jest.fn(async () =>
      accessRequest({ status: 'approved' }),
    );
    await show(<EntityLookerCoreContent />, {
      getTeamSeats: team,
      replaceMember,
    });
    expect(screen.getByRole('rowheader')).toHaveTextContent(
      'user-002@example.com',
    );
    expect(await violations()).toEqual([]);
    await userEvent.click(
      screen.getByRole('button', { name: /^Replace a member:/ }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: /Member who leaves/ }),
    );
    await userEvent.click(
      await screen.findByRole('option', { name: 'user-002@example.com' }),
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /new member/ }),
      'user-005@example.com',
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /Reason/ }),
      'Team change',
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Replace' }),
    );
    expect(replaceMember).toHaveBeenCalledWith({
      groupId: VIEW,
      outgoingUserEmail: 'user-002@example.com',
      incomingUserEmail: 'user-005@example.com',
      reason: 'Team change',
    });
    expect(await screen.findByText(/not applied yet/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the dialog on a refusal whose details are no list', async () => {
    await show(<EntityLookerCoreContent />, {
      getTeamSeats: team,
      replaceMember: async () => {
        throw noEmail();
      },
    });
    await userEvent.click(
      screen.getByRole('button', { name: /^Replace a member:/ }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: /Member who leaves/ }),
    );
    await userEvent.click(
      await screen.findByRole('option', { name: 'user-002@example.com' }),
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /new member/ }),
      'user-005@example.com',
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /Reason/ }),
      'Team change',
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Replace' }),
    );
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'has no e-mail in the catalog',
    );
  });

  it('offers no replacement to who may not', async () => {
    await show(<EntityLookerCoreContent />, {
      getTeamSeats: async () => ({
        groups: [{ ...group, canReplace: false, members: undefined }],
        hidden: 0,
      }),
    });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
  });

  const fill = async () => {
    await userEvent.click(
      screen.getByRole('button', { name: /^Replace a member:/ }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: /Member who leaves/ }),
    );
    await userEvent.click(
      await screen.findByRole('option', { name: 'user-002@example.com' }),
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /new member/ }),
      'user-005@example.com',
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /Reason/ }),
      'Team change',
    );
    return dialog;
  };

  it('keeps a readable annotation from being lost with a wrong address', () => {
    const named = (groups: string) =>
      teamOf({
        ...entity,
        metadata: {
          name: 'a',
          annotations: { 'looker-core.io/managed-groups': groups },
        },
      });
    expect(named('a@example.com, not-an-address')?.groupEmails).toEqual([
      'a@example.com',
    ]);
    expect(named('not-an-address')).toEqual({
      entityRef: 'group:default/a',
    });
    expect(named(' , ')).toBeUndefined();
  });

  it('says what is not priced, not read and not shown', async () => {
    await show(<EntityLookerCoreCard />, {
      getContext: async () => context({}, { currency: 'EUR' }),
      getTeamSeats: async () => ({
        groups: [
          {
            ...group,
            seatCap: 0,
            monthlyCost: null,
            idleOver30: 1,
            activityNotRead: 1,
          },
          { ...group, id: 'x', seats: 1, seatCap: 5, monthlyCost: 30 },
        ],
        hidden: 2,
      }),
    });
    expect(screen.getByText(/not priced/)).toHaveTextContent(
      '2 seats · not priced · 1 idle over 30 days · activity not read for 1 seat',
    );
    expect(screen.getByText(/1 of 5 seats/)).toHaveTextContent(
      'cost a month: 30 EUR',
    );
    expect(
      screen.getByText('2 more groups of this team are not shown to you.'),
    ).toBeInTheDocument();
  });

  it('shows the activity of each member as it was read', async () => {
    await show(<EntityLookerCoreContent />, {
      getTeamSeats: async () => ({
        groups: [
          {
            ...group,
            members: [
              {
                userEmail: 'user-002@example.com',
                provisionedAt: '2026-11-02T09:00:00.000Z',
                activity: 'read',
                lastQueryAt: '2026-12-20T09:00:00.000Z',
              },
              {
                userEmail: 'user-003@example.com',
                provisionedAt: '2026-11-02T09:00:00.000Z',
              },
            ],
          },
        ],
        hidden: 0,
      }),
    });
    const [, first, second] = screen.getAllByRole('row');
    expect(first).toHaveTextContent('2026-12-20');
    expect(second).toHaveTextContent('Not read');
  });

  it('promises nothing in shadow mode, nor anything about e-mails', async () => {
    const [dev] = context().environments;
    await show(<EntityLookerCoreContent />, {
      getContext: async () =>
        context(
          {},
          { shadowMode: true, environments: [{ ...dev, shadowMode: true }] },
        ),
      getTeamSeats: team,
      replaceMember: async () => accessRequest({ status: 'provisioned' }),
    });
    const dialog = await fill();
    expect(dialog).toHaveTextContent('Shadow mode: nothing is applied.');
    expect(dialog).toHaveTextContent('would take the seat');
    expect(dialog).toHaveTextContent('Make sure both people know');
    expect(dialog).not.toHaveTextContent(/notified|e-mail is sent/);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Replace' }),
    );
    expect(
      await screen.findByText('Recorded. Shadow mode: nothing is applied.'),
    ).toBeInTheDocument();
  });

  it.each([
    ['provisioned', 'Replaced.'],
    ['failed', 'The replacement was not made: the request was closed.'],
  ])('says what a replacement ending %s did', async (status, words) => {
    await show(<EntityLookerCoreContent />, {
      getTeamSeats: team,
      replaceMember: async () => accessRequest({ status }),
    });
    const dialog = await fill();
    expect(dialog).not.toHaveTextContent('Shadow mode');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Replace' }),
    );
    expect(await screen.findByText(words)).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('role', 'status'),
    );
  });

  it('reads the team again after a refusal, and moves the focus to the group', async () => {
    const getTeamSeats = jest.fn(team);
    await show(<EntityLookerCoreContent />, {
      getTeamSeats,
      replaceMember: async () => {
        throw new LookerApiError('NOT_A_MEMBER', 'Gone', 409);
      },
    });
    const dialog = await fill();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Replace' }),
    );
    await within(dialog).findByRole('alert');
    expect(getTeamSeats).toHaveBeenCalledTimes(2);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' }),
    );
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
  });

  const thenLost = () => {
    const read = jest.fn(async () => {
      if (read.mock.calls.length > 1) {
        throw new LookerApiError('NETWORK', 'Could not be reached');
      }
      return team();
    });
    return read;
  };
  const replace = async () => {
    await userEvent.click(
      screen.getByRole('button', { name: /^Replace a member:/ }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: /Member who leaves/ }),
    );
    await userEvent.click(
      await screen.findByRole('option', { name: 'user-002@example.com' }),
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /new member/ }),
      'user-005@example.com',
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /Reason/ }),
      'Team change',
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Replace' }),
    );
    return dialog;
  };

  it('says that a replacement was made when the team cannot be read after it', async () => {
    await show(<EntityLookerCoreContent />, {
      getTeamSeats: thenLost(),
      replaceMember: async () => accessRequest({ status: 'provisioned' }),
    });
    await replace();
    expect(await screen.findByRole('alert')).toHaveTextContent('read earlier');
    expect(screen.getByRole('rowheader')).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toHaveTextContent('Replaced.'),
    );
  });

  it('keeps the dialog and what was typed when the connection is lost', async () => {
    const getTeamSeats = thenLost();
    await show(<EntityLookerCoreContent />, {
      getTeamSeats,
      replaceMember: async () => {
        throw new LookerApiError('NETWORK', 'Could not be reached');
      },
    });
    const dialog = await replace();
    await waitFor(() => expect(getTeamSeats).toHaveBeenCalledTimes(2));
    await within(dialog).findByRole('alert');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(
      within(dialog).getByRole('textbox', { name: /new member/ }),
    ).toHaveValue('user-005@example.com');
    expect(within(dialog).getByRole('textbox', { name: /Reason/ })).toHaveValue(
      'Team change',
    );
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });
});
