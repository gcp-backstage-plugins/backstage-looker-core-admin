/**
 * Who waits for a seat, and which seats that asks for (owner's decision on #21): the seat of somebody inactive is
 * taken back only while a cap holds a queued request back, as many as wait and no more.
 */
import {
  planReclaim,
  type LookerCoreAdminConfig,
  type ReclaimableSeat,
  type SeatState,
  type TierPolicy,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { LookerStore } from '../database/LookerStore';

/** The groups, caps, seats held or reserved and the waiting list of a tier. */
export async function seatState(
  store: LookerStore,
  tier: TierPolicy,
): Promise<SeatState> {
  const groups = (await store.listGroups({ activeOnly: true })).filter(
    g => g.roleTier === tier.id,
  );
  const groupIds = groups.map(g => g.id);
  const seats = groupIds.length
    ? (await store.listSeats({})).filter(s => groupIds.includes(s.groupId))
    : [];
  const requests = groupIds.length
    ? await store.listRequests({
        statuses: ['approved', 'queued'],
        groupIds,
      })
    : [];
  return {
    groups: groups.map(g => ({
      id: g.id,
      tierId: g.roleTier,
      seatCap: g.seatCap,
    })),
    tierCaps: { [tier.id]: tier.globalSeatCap },
    activeSeats: [
      ...seats,
      ...requests.filter(
        r => r.status === 'approved' && r.requestType === 'grant',
      ),
    ].map(s => ({ groupId: s.groupId })),
    queue: requests
      .filter(r => r.status === 'queued')
      .map(r => ({
        requestId: r.id,
        groupId: r.groupId,
        createdAt: r.createdAt,
        ...(r.queuedAt ? { queuedAt: r.queuedAt } : {}),
      })),
  };
}

export interface Demand {
  /** The seats to take back, among the candidates. */
  taken: Set<string>;
  /** The tiers in which somebody waits for a seat that a cap holds back, or not. */
  waiting: Set<string>;
}

/**
 * Among `candidates`, in the order of preference, the seats that who waits asks for. A removal already filed frees its
 * seat: it counts as gone, unless it is `judged`, the removal being looked at again.
 */
export async function selectForDemand(
  o: { store: LookerStore; config: LookerCoreAdminConfig },
  candidates: readonly ReclaimableSeat[],
  judged?: string,
): Promise<Demand> {
  const demand: Demand = { taken: new Set(), waiting: new Set() };
  const leaving = (
    await o.store.listRequests({ statuses: ['approved'] })
  ).filter(r => r.requestType === 'revoke' && r.id !== judged);
  for (const tier of Object.values(o.config.tiers)) {
    const state = await seatState(o.store, tier);
    if (!state.queue.length) continue;
    demand.waiting.add(tier.id);
    const activeSeats = [...state.activeSeats];
    for (const r of leaving) {
      const at = activeSeats.findIndex(s => s.groupId === r.groupId);
      if (at >= 0 && (await o.store.getSeat(r.groupId, r.targetEmail))) {
        activeSeats.splice(at, 1);
      }
    }
    for (const id of planReclaim({ ...state, activeSeats }, candidates)) {
      demand.taken.add(id);
    }
  }
  return demand;
}
