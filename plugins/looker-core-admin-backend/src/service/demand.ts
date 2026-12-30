/**
 * Who waits for a seat, and which seats that asks for (owner's decision on #21): the seat of somebody inactive is
 * taken back only while a cap holds a queued request back, and only when that lets it in.
 */
import {
  planReclaim,
  type LookerCoreAdminConfig,
  type ReclaimableSeat,
  type SeatState,
  type TierPolicy,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { LookerStore } from '../database/LookerStore';

const DAY_MS = 86_400_000;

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
  /** The tiers in which somebody waits for a seat, held back by a cap or not. */
  waiting: Set<string>;
  /** Where nobody can be served: a cap is below the seats held. */
  overCap: Array<{ tier: string; group: string }>;
}

/** A removal filed longer ago than this and still not written is not counted on to free its seat. */
export const PENDING_REMOVAL_DAYS = 7;

/**
 * Among `candidates`, in the order of preference, the seats that who waits asks for. A removal filed lately frees its
 * seat: it counts as gone, unless it is `judged`, the removal being looked at again. A waiting request that cannot be
 * given anything does not count: its account is no longer active, or its environment writes nothing (while another
 * one does).
 */
export async function selectForDemand(
  o: {
    store: LookerStore;
    config: LookerCoreAdminConfig;
    writesRefused?: boolean;
    activityOf?: (email: string) => Promise<string>;
    now?: () => Date;
  },
  candidates: readonly ReclaimableSeat[],
  judged?: string,
): Promise<Demand> {
  const demand: Demand = { taken: new Set(), waiting: new Set(), overCap: [] };
  const since =
    (o.now?.() ?? new Date()).getTime() - PENDING_REMOVAL_DAYS * DAY_MS;
  const groups = await o.store.listGroups({ activeOnly: true });
  const writesNothing = new Set(
    groups
      .filter(
        g =>
          o.config.shadowMode ||
          o.writesRefused ||
          (o.config.environments.find(e => e.id === g.env)?.shadowMode ?? true),
      )
      .map(g => g.id),
  );
  // With nothing written anywhere, or the inactivity only saying: the figures are those of the whole list.
  const real =
    !o.config.inactivity.shadowMode && writesNothing.size < groups.length;
  const leaving = (
    await o.store.listRequests({ statuses: ['approved'] })
  ).filter(
    r =>
      r.requestType === 'revoke' &&
      r.id !== judged &&
      Date.parse(r.createdAt) >= since &&
      !(real && writesNothing.has(r.groupId)),
  );
  for (const tier of Object.values(o.config.tiers)) {
    const state = await seatState(o.store, tier);
    const queue = [];
    for (const q of state.queue) {
      if (real && writesNothing.has(q.groupId)) continue;
      const request = await o.store.getRequest(q.requestId);
      const activity = await o
        .activityOf?.(request!.targetEmail)
        .catch(() => 'unknown');
      if (activity !== 'inactive') queue.push(q);
    }
    if (!queue.length) continue;
    demand.waiting.add(tier.id);
    const activeSeats = [...state.activeSeats];
    for (const r of leaving) {
      const at = activeSeats.findIndex(s => s.groupId === r.groupId);
      if (at >= 0 && (await o.store.getSeat(r.groupId, r.targetEmail))) {
        activeSeats.splice(at, 1);
      }
    }
    const plan = planReclaim({ ...state, activeSeats, queue }, candidates);
    for (const id of plan.taken) demand.taken.add(id);
    demand.overCap.push(
      ...plan.overCap.map(group => ({ tier: tier.id, group })),
    );
  }
  return demand;
}

/** A limit below the seats held or reserved: nothing frees for who waits behind it until enough are given up. */
export async function capsBelowHeld(o: {
  store: LookerStore;
  config: LookerCoreAdminConfig;
}) {
  const over: Array<{
    scope: 'group' | 'tier';
    id: string;
    held: number;
    cap: number;
  }> = [];
  for (const tier of Object.values(o.config.tiers)) {
    const state = await seatState(o.store, tier);
    for (const g of state.groups) {
      const held = state.activeSeats.filter(s => s.groupId === g.id).length;
      if (g.seatCap && held > g.seatCap) {
        over.push({ scope: 'group', id: g.id, held, cap: g.seatCap });
      }
    }
    const held = state.activeSeats.length;
    if (tier.globalSeatCap && held > tier.globalSeatCap) {
      over.push({ scope: 'tier', id: tier.id, held, cap: tier.globalSeatCap });
    }
  }
  return over;
}
