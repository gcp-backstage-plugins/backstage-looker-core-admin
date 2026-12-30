import {
  planPromotions,
  planReclaim,
  type ReclaimableSeat,
  type SeatState,
} from './queue';

const queued = (groupId: string, n: number) => ({
  requestId: `r${n}`,
  groupId,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
});
const seats = (...groups: string[]) => groups.map(groupId => ({ groupId }));
const held = (...groups: string[]) =>
  groups.map((groupId, i) => ({ id: `s${i}`, groupId }));

function state(o: Partial<SeatState> = {}): SeatState {
  return {
    groups: [
      { id: 'a', tierId: 't', seatCap: 2 },
      { id: 'b', tierId: 't' },
    ],
    tierCaps: {},
    activeSeats: seats('a', 'a'),
    queue: [],
    ...o,
  };
}

describe('planReclaim', () => {
  it('takes nothing while nobody waits, the cap reached or not', () => {
    expect(planReclaim(state(), held('a', 'a')).taken).toEqual([]);
  });

  it('takes nothing without a cap', () => {
    const s = state({
      groups: [{ id: 'a', tierId: 't' }],
      queue: [queued('a', 1)],
    });
    expect(planReclaim(s, held('a', 'a')).taken).toEqual([]);
  });

  it('takes as many as wait, the first of the candidates first', () => {
    const one = state({ queue: [queued('a', 1)] });
    expect(planReclaim(one, held('a', 'a')).taken).toEqual(['s0']);
    const three = state({ queue: [1, 2, 3].map(n => queued('a', n)) });
    expect(planReclaim(three, held('a', 'a')).taken).toEqual(['s0', 's1']);
  });

  it('takes nothing for who has a free seat already', () => {
    const s = state({ activeSeats: seats('a'), queue: [queued('a', 1)] });
    expect(planReclaim(s, held('a')).taken).toEqual([]);
  });

  it('takes a seat of the full group, not of another', () => {
    const s = state({
      activeSeats: seats('b', 'a', 'a'),
      queue: [queued('a', 1)],
    });
    expect(planReclaim(s, held('b', 'a', 'a')).taken).toEqual(['s1']);
  });

  it('takes any seat of a full tier', () => {
    const s = state({
      tierCaps: { t: 3 },
      activeSeats: seats('b', 'a', 'a'),
      queue: [queued('b', 1)],
    });
    expect(planReclaim(s, held('b', 'a', 'a')).taken).toEqual(['s0']);
    const other = state({
      tierCaps: { t: 2 },
      queue: [queued('b', 1)],
    });
    expect(planReclaim(other, held('a', 'a')).taken).toEqual(['s0']);
  });

  it('holds on random states: never more than wait, each one serving a request', () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const wrong: string[] = [];
    for (let run = 0; run < 2000; run++) {
      const groups = ['a', 'b', 'c'].map((id, i) => ({
        id,
        tierId: i === 2 ? 'u' : 't',
        seatCap: rand(4),
      }));
      const caps = { t: rand(7), u: rand(3) };
      // Any seats: the caps may have been lowered below them.
      const all: ReclaimableSeat[] = Array.from(
        { length: rand(10) },
        (_, n) => ({
          id: `s${n}`,
          groupId: groups[rand(3)].id,
        }),
      );
      const s: SeatState = {
        groups,
        tierCaps: caps,
        activeSeats: all,
        queue: Array.from({ length: rand(5) }, (_, n) =>
          queued(groups[rand(3)].id, n),
        ),
      };
      const candidates = all.filter(() => rand(3) > 0);
      const { taken } = planReclaim(s, candidates);
      const promoted = (without: string[]) =>
        planPromotions({
          ...s,
          activeSeats: all.filter(x => !without.includes(x.id)),
        }).length;
      if (taken.length > s.queue.length - promoted([]))
        wrong.push(`${run} more`);
      if (promoted(taken) !== promoted([]) + taken.length) {
        wrong.push(`${run} useless`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each([1, 6, 20])(
    'takes nothing from a group whose cap was lowered below its seats, %s waiting, and says so',
    waiting => {
      const s = state({
        groups: [{ id: 'a', tierId: 't', seatCap: 5 }],
        activeSeats: seats(...Array(10).fill('a')),
        queue: Array.from({ length: waiting }, (_, n) => queued('a', n)),
      });
      expect(planReclaim(s, held(...Array(10).fill('a')))).toEqual({
        taken: [],
        overCap: ['a'],
      });
    },
  );
});
