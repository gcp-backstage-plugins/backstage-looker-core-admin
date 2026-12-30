/** What a catalog entity says about its Looker team (`templates/catalog-entities.example.yaml`). */
import { stringifyEntityRef, type Entity } from '@backstage/catalog-model';
import {
  teamSeatsBodySchema,
  type TeamSeatsBody,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';

const DOMAIN = 'looker-core.io/domain';
const GROUPS = 'looker-core.io/managed-groups';

/** How an entity names its team, or `undefined` when it does not. */
export function teamOf(entity: Entity): TeamSeatsBody | undefined {
  const annotations = entity.metadata.annotations ?? {};
  const domain = annotations[DOMAIN]?.trim() || undefined;
  const named = (annotations[GROUPS] ?? '')
    .split(',')
    .map(address => address.trim())
    .filter(Boolean);
  // One address that is not one would have the whole question refused, and the team hidden with it.
  const groupEmails = named.filter(
    address =>
      teamSeatsBodySchema.safeParse({ groupEmails: [address] }).success,
  );
  if (!domain && named.length === 0) return undefined;
  return {
    entityRef: stringifyEntityRef(entity),
    ...(domain ? { domain } : {}),
    ...(groupEmails.length ? { groupEmails } : {}),
  };
}

/** Whether the screens of the plugin are offered on an entity. @public */
export const isLookerEntity = (entity: Entity) => teamOf(entity) !== undefined;
