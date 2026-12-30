import { mockServices } from '@backstage/backend-test-utils';
import {
  createInMemoryAuditLog,
  createSimulatedCloudIdentityGroupsClient,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { ManagedGroup } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import {
  createMembershipWriter,
  NotManagedGroupError,
} from './membershipWriter';

const group: ManagedGroup = {
  id: 'env-a:looker-alpha-viewers@example.com',
  env: 'env-a',
  domain: 'domain-alpha',
  roleTier: 'viewer',
  groupEmail: 'looker-alpha-viewers@example.com',
  preApproved: true,
  active: true,
};

function setup(
  shadowMode: boolean,
  groups: ManagedGroup[] = [group],
  writesRefused = false,
) {
  const client = createSimulatedCloudIdentityGroupsClient({
    [group.groupEmail]: [],
  });
  const addMember = jest.spyOn(client, 'addMember');
  const removeMember = jest.spyOn(client, 'removeMember');
  const audit = createInMemoryAuditLog();
  const writer = createMembershipWriter({
    groupsClient: client,
    audit,
    logger: mockServices.logger.mock(),
    shadowModeFor: () => shadowMode,
    getGroup: async id => groups.find(g => g.id === id),
    writesRefused,
  });
  return { client, addMember, removeMember, audit, writer };
}

const op = {
  groupId: group.id,
  email: 'User-001@Example.com',
  actor: 'approver-1@example.com',
  reason: 'Approved request',
};

describe('membership writer (shadow write boundary)', () => {
  it('in shadow mode, calls nothing and audits one shadow_skip', async () => {
    const h = setup(true);
    expect(await h.writer.add(op)).toEqual({ executed: false });
    expect(h.addMember).not.toHaveBeenCalled();
    expect(h.audit.entries).toEqual([
      expect.objectContaining({
        action: 'looker.membership.add',
        target: 'user-001@example.com',
        actor: 'approver-1@example.com',
        dryRun: true,
        details: expect.objectContaining({
          groupId: group.id,
          outcome: 'shadow_skip',
        }),
      }),
    ]);
  });

  it('with shadow mode off, calls the client once and audits dry_run false', async () => {
    const h = setup(false);
    expect(await h.writer.add(op)).toEqual({ executed: true });
    expect(h.addMember).toHaveBeenCalledTimes(1);
    expect(h.addMember).toHaveBeenCalledWith(
      group.groupEmail,
      'user-001@example.com',
    );
    expect(
      h.client.state.get(group.groupEmail)?.has('user-001@example.com'),
    ).toBe(true);
    expect(h.audit.entries).toEqual([
      expect.objectContaining({
        dryRun: false,
        details: expect.objectContaining({ outcome: 'executed' }),
      }),
    ]);
  });

  it('removes through the same boundary', async () => {
    const h = setup(false);
    await h.writer.add(op);
    await h.writer.remove(op);
    expect(h.removeMember).toHaveBeenCalledWith(
      group.groupEmail,
      'user-001@example.com',
    );
    expect(h.audit.entries.map(e => e.action)).toEqual([
      'looker.membership.add',
      // Written before the removal leaves; the row after it says what became of it.
      'looker.membership.remove_sending',
      'looker.membership.remove',
    ]);
  });

  it.each([
    ['unknown', []],
    ['inactive', [{ ...group, active: false }]],
  ])('refuses to add to a %s group', async (_n, groups) => {
    const h = setup(false, groups as ManagedGroup[]);
    await expect(h.writer.add(op)).rejects.toBeInstanceOf(NotManagedGroupError);
    expect(h.addMember).not.toHaveBeenCalled();
  });

  it('refuses to remove from a group that was never managed', async () => {
    const h = setup(false, []);
    await expect(h.writer.remove(op)).rejects.toBeInstanceOf(
      NotManagedGroupError,
    );
    expect(h.removeMember).not.toHaveBeenCalled();
  });

  it('still removes from a group dropped from the configuration (#39)', async () => {
    const h = setup(false, [{ ...group, active: false }]);
    expect(await h.writer.remove(op)).toEqual({ executed: true });
    expect(h.audit.entries.map(e => e.action)).toEqual([
      'looker.membership.remove_sending',
      'looker.membership.remove',
    ]);
  });

  it('tells whether an account is in the group, whatever the case of its address', async () => {
    const h = setup(false);
    await h.client.addMember(group.groupEmail, 'user-001@example.com');
    await expect(h.writer.isMember(op)).resolves.toBe(true);
    await expect(
      h.writer.isMember({ ...op, email: 'user-002@example.com' }),
    ).resolves.toBe(false);
  });

  it.each([
    ['member', true],
    ['absent', false],
  ] as const)(
    'takes a direct look-up answering %s, without listing the group',
    async (status, expected) => {
      const h = setup(false);
      const lookup = jest
        .spyOn(h.client, 'lookupMember')
        .mockResolvedValue({ status });
      const list = jest.spyOn(h.client, 'listMembers');

      await expect(h.writer.isMember(op)).resolves.toBe(expected);
      expect(lookup).toHaveBeenCalledWith(
        group.groupEmail,
        'user-001@example.com',
      );
      expect(list).not.toHaveBeenCalled();
    },
  );

  it.each([
    'denied',
    'group_not_found',
    'expired',
    'unavailable',
    'unreadable',
  ] as const)(
    'cannot tell, and does not list the group, when the look-up is unknown (%s)',
    async reason => {
      const h = setup(false);
      jest
        .spyOn(h.client, 'lookupMember')
        .mockResolvedValue({ status: 'unknown', reason });
      const list = jest.spyOn(h.client, 'listMembers');

      await expect(h.writer.isMember(op)).resolves.toBeUndefined();
      expect(list).not.toHaveBeenCalled();
    },
  );

  // What a non-member of a group of more than one page (1,000 members) reads.
  it.each([
    ['a member', ['user-001@example.com'], true],
    ['not a member', [], false],
  ])(
    'lists the group when the look-up cannot confirm that the account is %s',
    async (_n, members, expected) => {
      const h = setup(false);
      for (const m of members) await h.client.addMember(group.groupEmail, m);
      jest
        .spyOn(h.client, 'lookupMember')
        .mockResolvedValue({ status: 'unknown', reason: 'unconfirmed' });
      const list = jest.spyOn(h.client, 'listMembers');

      await expect(h.writer.isMember(op)).resolves.toBe(expected);
      expect(list).toHaveBeenCalledTimes(1);
    },
  );

  it('lists the group with a client of the adopter that has no look-up', async () => {
    const h = setup(false);
    Object.assign(h.client, { lookupMember: undefined });
    const list = jest.spyOn(h.client, 'listMembers');

    await expect(h.writer.isMember(op)).resolves.toBe(false);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('cannot tell when the look-up fails', async () => {
    const h = setup(false);
    jest
      .spyOn(h.client, 'lookupMember')
      .mockRejectedValue(new Error('not an e-mail'));

    await expect(h.writer.isMember(op)).resolves.toBeUndefined();
  });

  it.each([
    ['shadow mode', true, false, [group]],
    ['gcp-core refusing writes', false, true, [group]],
    ['a group no longer managed', false, false, [{ ...group, active: false }]],
  ])(
    'cannot tell, and reads nothing, in %s',
    async (_n, shadowMode, writesRefused, groups) => {
      const h = setup(shadowMode, groups as ManagedGroup[], writesRefused);
      const read = jest.spyOn(h.client, 'listMembers');
      const lookup = jest.spyOn(h.client, 'lookupMember');
      await expect(h.writer.isMember(op)).resolves.toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('audits a failed write and rethrows it', async () => {
    const h = setup(false);
    h.addMember.mockRejectedValueOnce(new Error('upstream down'));
    await expect(h.writer.add(op)).rejects.toThrow('upstream down');
    expect(h.audit.entries).toEqual([
      expect.objectContaining({
        dryRun: false,
        details: expect.objectContaining({ outcome: 'failed' }),
      }),
    ]);
  });

  it('decides shadow mode per environment', async () => {
    const client = createSimulatedCloudIdentityGroupsClient({});
    const addMember = jest.spyOn(client, 'addMember');
    const shadowModeFor = jest.fn((env: string) => env !== 'env-a');
    const writer = createMembershipWriter({
      groupsClient: client,
      audit: createInMemoryAuditLog(),
      logger: mockServices.logger.mock(),
      shadowModeFor,
      getGroup: async () => group,
    });
    await writer.add(op);
    expect(shadowModeFor).toHaveBeenCalledWith('env-a');
    expect(addMember).toHaveBeenCalledTimes(1);
  });
});
