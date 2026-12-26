import type { Entity } from '@backstage/catalog-model';
import { EntityProvider } from '@backstage/plugin-catalog-react';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { lookerApiRef, type LookerApi } from '../api';
import { isLookerEntity, teamOf } from '../entity';
import {
  accessRequest,
  fakeApi,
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
});
