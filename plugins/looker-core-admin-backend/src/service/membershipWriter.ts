import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  shadowWrite,
  type AuditLog,
  type CloudIdentityGroupsClient,
  type TelemetryRecorder,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  normalizeEmail,
  type ManagedGroup,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { callOrigin } from './callOrigin';

/**
 * The group is not an entry of the managed registry (or, to add, not an active one): the write never reaches Cloud
 * Identity. @public
 */
export class NotManagedGroupError extends Error {
  readonly name = 'NotManagedGroupError';
}

/** @public */
export interface MembershipOperation {
  groupId: string;
  email: string;
  /** Lowercased e-mail of the person acting, or `system:<job>`. */
  actor: string;
  reason?: string;
  ticketRef?: string;
  /** Extra audit details (request id, replacement id); never a token or a directory payload. */
  details?: Record<string, unknown>;
}

/** @public */
export interface MembershipWriter {
  /**
   * Whether the account is a direct member of the group now. `undefined` when it cannot be told: the group could not
   * be read, or nothing is sent for its environment (shadow mode). `undefined` is never "absent".
   */
  isMember(
    op: Pick<MembershipOperation, 'groupId' | 'email'>,
  ): Promise<boolean | undefined>;
  add(op: MembershipOperation): Promise<{ executed: boolean }>;
  remove(op: MembershipOperation): Promise<{ executed: boolean }>;
}

/**
 * The only path from the plugin to a Cloud Identity write (spec §3.1, SUITE.md §5 Writes). It refuses any group
 * outside the managed registry, and adds only to an active one (a removal from a group dropped from the
 * configuration still runs, operator decision of 2026-12-07, #39), then goes through gcp-core `shadowWrite()`: in shadow mode nothing is
 * called and one `shadow_skip` row is audited; otherwise the client is called once and the outcome is audited.
 * Shadow mode is decided per environment (`lookerCoreAdmin.shadowMode` or the environment's own).
 *
 * @public
 */
export function createMembershipWriter(options: {
  groupsClient: CloudIdentityGroupsClient;
  audit: AuditLog;
  logger: LoggerService;
  shadowModeFor: (env: string) => boolean;
  getGroup: (id: string) => Promise<ManagedGroup | undefined>;
  /** The groups client refuses every write (`gcpCore.shadowMode`): nothing is read either. */
  writesRefused?: boolean;
  /** Records each call really sent; absent when the groups client is simulated. */
  telemetry?: TelemetryRecorder;
}): MembershipWriter {
  const write = async (kind: 'add' | 'remove', op: MembershipOperation) => {
    const group = await options.getGroup(op.groupId);
    if (!group || (kind === 'add' && !group.active)) {
      throw new NotManagedGroupError(
        `group ${op.groupId} is not an active managed group`,
      );
    }
    const member = normalizeEmail(op.email);
    const result = await shadowWrite({
      shadowMode: options.shadowModeFor(group.env),
      logger: options.logger,
      action: `looker.membership.${kind}`,
      target: member,
      actor: normalizeEmail(op.actor),
      audit: options.audit,
      reason: op.reason,
      ticketRef: op.ticketRef,
      details: {
        ...op.details,
        groupId: group.id,
        groupEmail: group.groupEmail,
        env: group.env,
      },
      write: () => {
        const send = () =>
          kind === 'add'
            ? options.groupsClient.addMember(group.groupEmail, member)
            : options.groupsClient.removeMember(group.groupEmail, member);
        return options.telemetry
          ? options.telemetry.track(
              {
                target: 'cloudidentity',
                operation: `memberships.${kind}`,
                origin: callOrigin(),
              },
              send,
            )
          : send();
      },
    });
    return { executed: result.executed };
  };
  const isMember = async (
    op: Pick<MembershipOperation, 'groupId' | 'email'>,
  ) => {
    const group = await options.getGroup(op.groupId);
    if (
      !group?.active ||
      options.writesRefused ||
      options.shadowModeFor(group.env)
    ) {
      return undefined;
    }
    const list = () => options.groupsClient.listMembers(group.groupEmail);
    try {
      const members = await (options.telemetry
        ? options.telemetry.track(
            {
              target: 'cloudidentity',
              operation: 'memberships.list',
              origin: callOrigin(),
            },
            list,
          )
        : list());
      const email = normalizeEmail(op.email);
      return members.some(m => normalizeEmail(m.email) === email);
    } catch (e) {
      options.logger.warn(
        `Members of group ${group.id} could not be read (${
          e instanceof Error ? e.name : 'unknown error'
        })`,
      );
      return undefined;
    }
  };
  return {
    isMember,
    add: op => write('add', op),
    remove: op => write('remove', op),
  };
}
