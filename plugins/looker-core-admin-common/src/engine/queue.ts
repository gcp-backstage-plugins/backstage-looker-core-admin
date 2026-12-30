/**
 * Seat caps and the deterministic FIFO waitlist (spec §3.4). Pure: state in, decisions out.
 */

/** @public */
export interface QueuedRequest {
  requestId: string;
  groupId: string;
  /** ISO 8601 creation time: the order key when `queuedAt` is absent or unreadable. */
  createdAt: string;
  /** ISO 8601 time the request entered the queue (#38): the order key; ties are broken by `requestId`. */
  queuedAt?: string;
}

/** @public */
export interface SeatState {
  groups: ReadonlyArray<{ id: string; tierId: string; seatCap?: number }>;
  /** Global seat cap per tier id (absent or 0: none). */
  tierCaps: Readonly<Record<string, number | undefined>>;
  /** One entry per active seat. */
  activeSeats: ReadonlyArray<{ groupId: string }>;
  queue: readonly QueuedRequest[];
}

/** @public */
export interface SeatAvailability {
  available: boolean;
  /** Free seats under the group cap, `null` when the group has no cap. */
  groupFree: number | null;
  /** Free seats under the tier global cap, `null` when the tier has no cap. */
  tierFree: number | null;
}

const capOf = (cap: number | undefined) => (cap && cap > 0 ? cap : null);

/**
 * Queue entry time (operator decision of 2026-12-06, #38), else creation time (rows queued before the column
 * existed); an unreadable time sorts after every dated request, so it can never jump the queue.
 */
const enteredAt = (r: QueuedRequest) => {
  const queued = r.queuedAt === undefined ? NaN : Date.parse(r.queuedAt);
  if (!Number.isNaN(queued)) return queued;
  const created = Date.parse(r.createdAt);
  return Number.isNaN(created) ? Number.POSITIVE_INFINITY : created;
};

function fifo(a: QueuedRequest, b: QueuedRequest): number {
  const ta = enteredAt(a);
  const tb = enteredAt(b);
  if (ta !== tb) return ta < tb ? -1 : 1;
  if (a.requestId === b.requestId) return 0;
  return a.requestId < b.requestId ? -1 : 1;
}

function counts(state: SeatState) {
  const tierOf = new Map(state.groups.map(g => [g.id, g.tierId]));
  const byGroup = new Map<string, number>();
  const byTier = new Map<string, number>();
  for (const seat of state.activeSeats) {
    byGroup.set(seat.groupId, (byGroup.get(seat.groupId) ?? 0) + 1);
    const tierId = tierOf.get(seat.groupId);
    if (tierId !== undefined) byTier.set(tierId, (byTier.get(tierId) ?? 0) + 1);
  }
  return { byGroup, byTier };
}

function freeSeats(
  state: SeatState,
  groupId: string,
  used: { byGroup: Map<string, number>; byTier: Map<string, number> },
): SeatAvailability {
  const group = state.groups.find(g => g.id === groupId);
  if (!group) return { available: false, groupFree: 0, tierFree: 0 };
  const groupCap = capOf(group.seatCap);
  const tierCap = capOf(state.tierCaps[group.tierId]);
  const groupFree =
    groupCap === null
      ? null
      : Math.max(0, groupCap - (used.byGroup.get(groupId) ?? 0));
  const tierFree =
    tierCap === null
      ? null
      : Math.max(0, tierCap - (used.byTier.get(group.tierId) ?? 0));
  return {
    available: (groupFree ?? 1) > 0 && (tierFree ?? 1) > 0,
    groupFree,
    tierFree,
  };
}

/**
 * Whether a seat is free in a group, under both its own cap and its tier's global cap (the tighter one decides).
 *
 * @public
 */
export function seatAvailability(
  state: SeatState,
  groupId: string,
): SeatAvailability {
  return freeSeats(state, groupId, counts(state));
}

/**
 * Queue position of each request within its group's queue, from 1, FIFO by queue entry time (else creation time) then id.
 *
 * @public
 */
export function computeQueuePositions(
  queue: readonly QueuedRequest[],
): Record<string, number> {
  const positions: Record<string, number> = {};
  const next = new Map<string, number>();
  for (const request of [...queue].sort(fifo)) {
    const position = (next.get(request.groupId) ?? 0) + 1;
    next.set(request.groupId, position);
    positions[request.requestId] = position;
  }
  return positions;
}

/**
 * The queued requests to promote now, in order: global FIFO, each one only if its group and tier still have a free
 * seat after the promotions before it. A request never jumps ahead of an older one of the same group.
 *
 * @public
 */
export function planPromotions(state: SeatState): string[] {
  const used = counts(state);
  const blocked = new Set<string>();
  const promoted: string[] = [];
  for (const request of [...state.queue].sort(fifo)) {
    if (blocked.has(request.groupId)) continue;
    if (!freeSeats(state, request.groupId, used).available) {
      blocked.add(request.groupId);
      continue;
    }
    promoted.push(request.requestId);
    used.byGroup.set(
      request.groupId,
      (used.byGroup.get(request.groupId) ?? 0) + 1,
    );
    const tierId = state.groups.find(g => g.id === request.groupId)?.tierId;
    if (tierId !== undefined)
      used.byTier.set(tierId, (used.byTier.get(tierId) ?? 0) + 1);
  }
  return promoted;
}

/** @public A seat that could be taken back for somebody who waits. */
export interface ReclaimableSeat {
  id: string;
  groupId: string;
}

/** @public */
export interface ReclaimPlan {
  /** The seats to take back, in the order chosen. */
  taken: string[];
  /**
   * The groups whose next waiting request is not served because a cap is already below the seats held: one removal
   * would not let it in.
   */
  overCap: string[];
}

/**
 * The seats to take back now so that who waits can be served (owner's decision on #21): only for a queued request a
 * cap holds back, and only when one removal lets that request in, so that no seat is ever taken for nobody. None
 * without a cap or a queue, none while the caps are already below the seats held. The queue is served in its own
 * order; a full group needs a seat of that group, a full tier any seat of the tier. `candidates` are in the order of
 * preference.
 *
 * @public
 */
export function planReclaim(
  state: SeatState,
  candidates: readonly ReclaimableSeat[],
): ReclaimPlan {
  const used = counts(state);
  const tierOf = new Map(state.groups.map(g => [g.id, g.tierId]));
  const add = (groupId: string, n: number) => {
    used.byGroup.set(groupId, (used.byGroup.get(groupId) ?? 0) + n);
    const tierId = tierOf.get(groupId);
    if (tierId !== undefined) {
      used.byTier.set(tierId, (used.byTier.get(tierId) ?? 0) + n);
    }
  };
  const over = (groupId: string) => {
    const group = state.groups.find(g => g.id === groupId);
    const groupCap = capOf(group?.seatCap);
    const tierCap = capOf(group && state.tierCaps[group.tierId]);
    return (
      (groupCap !== null && (used.byGroup.get(groupId) ?? 0) > groupCap) ||
      (tierCap !== null && (used.byTier.get(group!.tierId) ?? 0) > tierCap)
    );
  };
  const left = [...candidates];
  const taken: string[] = [];
  const overCap = new Set<string>();
  for (const request of [...state.queue].sort(fifo)) {
    if (!freeSeats(state, request.groupId, used).available) {
      const found = left.findIndex(c => {
        add(c.groupId, -1);
        const lets = freeSeats(state, request.groupId, used).available;
        add(c.groupId, 1);
        return lets;
      });
      if (found < 0) {
        if (over(request.groupId)) overCap.add(request.groupId);
        continue;
      }
      const [seat] = left.splice(found, 1);
      taken.push(seat.id);
      add(seat.groupId, -1);
    }
    add(request.groupId, 1);
  }
  return { taken, overCap: [...overCap] };
}
