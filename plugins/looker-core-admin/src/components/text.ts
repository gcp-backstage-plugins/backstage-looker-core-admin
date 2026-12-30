/** The words of statuses, decision reasons and policy refusals: nothing is said by a colour or a code alone. */
import type { RagStatus } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type {
  LookerContext,
  ManagedGroup,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';

export const REQUEST_STATUS: Record<string, [RagStatus, string]> = {
  pending_approval: ['amber', 'Waiting for an approver'],
  queued: ['amber', 'In the waiting list'],
  approved: ['amber', 'Approved, not applied yet'],
  provisioned: ['green', 'Access given'],
  revoked: ['grey', 'Access removed'],
  rejected: ['red', 'Closed'],
  failed: ['red', 'Failed'],
  withdrawn: ['grey', 'Withdrawn'],
};

const CODES: Record<string, string> = {
  CLOSED_BY_SYSTEM: 'Closed automatically. Ask an approver for the details.',
  MEMBER_KEPT: 'Nothing was removed from the group.',
  SUPERSEDED: 'No longer needed.',
  UPSTREAM_UNAVAILABLE: 'Nothing was changed: a service did not answer.',
  GROUP_INACTIVE: 'This group is not managed any more.',
  GROUP_INACTIVE_REFUSAL: 'This group is not managed any more.',
  UNKNOWN_GROUP: 'This group does not exist.',
  UNKNOWN_TIER: 'This group has no configured tier.',
  ALREADY_MEMBER: 'This account already has a seat in this group.',
  DUPLICATE_REQUEST: 'A request for this group is already open.',
  NO_APPROVER: 'Nobody is configured to approve this request.',
  TARGET_INACTIVE: 'The directory reports this account as inactive.',
  TARGET_UNCONFIRMED: 'The directory did not confirm this account in time.',
  TARGET_REFUSED: 'Google Groups refused this account.',
  INCOMING_INACTIVE: 'The directory reports the incoming account as inactive.',
  USER_DOMAIN_NOT_ALLOWED: 'This e-mail domain may not receive a seat.',
  REMOVAL_PENDING:
    'A removal of this account from the group is still to be applied. Try again later.',
  NOT_A_MEMBER: 'This account has no seat in this group.',
  NOT_ALLOWED: 'You may not do this.',
  NOT_AN_APPROVER: 'You may not decide this request.',
  NOT_PENDING: 'This request is not waiting any more.',
  NOT_APPROVED: 'This request is not approved and waiting to be applied.',
  NOT_CANCELLABLE: 'A removal cannot be cancelled.',
  DEPARTURE_NOT_CONFIRMED:
    'The departure was not confirmed: nothing was removed.',
  LIST_CHANGED: 'The list changed: read it again, nothing was imported.',
  ALREADY_IMPORTED: 'Another administrator imported meanwhile.',
  ADOPTION_RUNNING: 'Another run is going on.',
};

/** A code in words; what a person typed as a reason is shown as it is. */
export const words = (code: string) => CODES[code] ?? code;

/** "Development · domain-alpha · Viewer", from what the server says of a group. */
export function groupLabel(
  groupId: string,
  groups: ReadonlyArray<
    Pick<ManagedGroup, 'id' | 'env' | 'domain' | 'roleTier'>
  >,
  context: LookerContext,
): string {
  const group = groups.find(g => g.id === groupId);
  if (!group) return 'A group that is not managed any more';
  const env = context.environments.find(e => e.id === group.env);
  const tier = context.tiers.find(t => t.id === group.roleTier);
  return [
    env?.name ?? group.env,
    group.domain,
    tier?.displayName ?? group.roleTier,
  ].join(' · ');
}
