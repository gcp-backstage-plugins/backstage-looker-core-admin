/**
 * Domain types shared by the engines, the backend and the frontend (spec §3, §5.1). Pure data, no behaviour.
 */
import { isValidEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';

/**
 * The three Looker (Google Cloud core) user types (ADR 0002 fact 1,
 * https://docs.cloud.google.com/looker/docs/looker-core-edition-types).
 *
 * @public
 */
export type LicenceTier = 'developer' | 'standard' | 'viewer';

/** @public */
export const LICENCE_TIERS: readonly LicenceTier[] = [
  'developer',
  'standard',
  'viewer',
];

/**
 * Notice-before-reclaim policy of a tier (spec §4.3), in days.
 *
 * @public
 */
export interface InactivityPolicy {
  graceDays: number;
  warn1Days: number;
  warn2Days: number;
  reclaimDays: number;
}

/**
 * A configured tier: a governance label (its id) counted and priced as a Looker licence tier.
 *
 * @public
 */
export interface TierPolicy {
  id: string;
  displayName: string;
  licenceTier: LicenceTier;
  monthlyUnitCost?: number;
  globalSeatCap?: number;
  requireApproval: boolean;
  /** Whether the group manager may approve requests of this tier (default: not for the Developer licence tier). */
  managerCanApprove: boolean;
  inactivityPolicy?: InactivityPolicy;
}

/**
 * A role-scoped Google Group managed by the plugin (spec §5.1 `managed_groups`).
 *
 * @public
 */
export interface ManagedGroup {
  id: string;
  env: string;
  domain: string;
  costCenter?: string;
  catalogEntityRef?: string;
  roleTier: string;
  groupEmail: string;
  managerEmail?: string;
  preApproved: boolean;
  seatCap?: number;
  active: boolean;
}

/**
 * Lifecycle of an access request (spec §5.1 `access_requests.status`).
 *
 * @public
 */
export type RequestStatus =
  | 'pending_approval'
  | 'queued'
  | 'approved'
  | 'rejected'
  | 'provisioned'
  | 'revoked'
  /** The Cloud Identity write was refused for good (operator decision of 2026-12-07); the seat is released. */
  | 'failed'
  | 'withdrawn';

/**
 * Lifecycle of a seat (spec §5.1 `memberships.status`).
 *
 * @public
 */
export type MembershipStatus =
  | 'active'
  | 'idle_warned'
  | 'departed'
  | 'reclaimed';

/**
 * Kinds of governance anomalies (spec §5.1 `drift_findings.finding_type`, plus `tier_mismatch`, ADR 0002).
 *
 * @public
 */
export type DriftFindingType =
  | 'unmanaged_looker_user'
  | 'direct_iam_binding'
  | 'orphaned_group_member'
  | 'unseated_group_member'
  | 'departed_user'
  | 'unconfirmed_account'
  | 'tier_mismatch';

/** Lowercases and trims an e-mail, the identity key of the suite (SUITE.md §5). @public */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Whether a normalised e-mail is one gcp-core's Cloud Identity client accepts: the suite's one format (gcp-core
 * `isValidEmail`, SUITE.md §5 "Identity") without a quote or backslash, the check the client runs before every
 * call (`celEmail`, backstage-gcp-core `plugins/gcp-core-node/src/clients/google/util.ts:26-29` at 11f268d: it
 * refuses `'`, `"` and `\`, so the address can sit in a CEL string). An IAM prefix (`user:`), which `isValidEmail`
 * strips before it checks, does not pass: the value is used as given.
 *
 * @public
 */
export function isSuiteEmail(email: string): boolean {
  return !email.includes(':') && isValidEmail(email) && !/['"\\]/.test(email);
}
