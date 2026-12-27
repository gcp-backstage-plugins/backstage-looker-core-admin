import { summariseSeats } from './cost';
import { group, tier } from './testFixtures';

const groups = [
  group({
    id: 'gA-v',
    domain: 'domain-alpha',
    costCenter: 'cc-alpha',
    roleTier: 'viewer',
  }),
  group({
    id: 'gA-d',
    domain: 'domain-alpha',
    costCenter: 'cc-alpha',
    roleTier: 'developer',
  }),
  group({
    id: 'gB-s',
    domain: 'domain-beta',
    costCenter: undefined,
    roleTier: 'standard',
  }),
  group({
    id: 'gB-ca',
    domain: 'domain-beta',
    costCenter: 'cc-beta',
    roleTier: 'conversational_analytics',
  }),
];
const tiers = {
  viewer: tier({ id: 'viewer', monthlyUnitCost: 30, globalSeatCap: 4 }),
  developer: tier({
    id: 'developer',
    licenceTier: 'developer',
    monthlyUnitCost: 125,
  }),
  standard: tier({ id: 'standard', licenceTier: 'standard' }),
  conversational_analytics: tier({
    id: 'conversational_analytics',
    licenceTier: 'viewer',
  }),
};
const m = (
  groupId: string,
  idleDays: number | null,
  status = 'active' as const,
) => ({ groupId, idleDays, status });
const memberships = [
  m('gA-v', 1),
  m('gA-v', 35),
  m('gA-v', 70, 'idle_warned' as 'active'),
  m('gA-d', 2),
  m('gB-s', null),
  m('gB-ca', 61),
  { groupId: 'gA-v', idleDays: 400, status: 'reclaimed' as const },
];

describe('summariseSeats', () => {
  const summary = summariseSeats(memberships, groups, tiers);

  it('counts active seats per tier with caps, utilisation, idle buckets and cost', () => {
    expect(summary.byTier).toEqual([
      {
        key: 'conversational_analytics',
        licenceTier: 'viewer',
        seats: 1,
        cap: null,
        utilisation: null,
        idleOver30: 1,
        idleOver60: 1,
        activityNotRead: 0,
        activityOld: 0,
        oldestReadAt: null,
        monthlyCost: 30,
        annualCost: 360,
        unpricedSeats: 0,
      },
      {
        key: 'developer',
        licenceTier: 'developer',
        seats: 1,
        cap: null,
        utilisation: null,
        idleOver30: 0,
        idleOver60: 0,
        activityNotRead: 0,
        activityOld: 0,
        oldestReadAt: null,
        monthlyCost: 125,
        annualCost: 1500,
        unpricedSeats: 0,
      },
      {
        key: 'standard',
        licenceTier: 'standard',
        seats: 1,
        cap: null,
        utilisation: null,
        idleOver30: 0,
        idleOver60: 0,
        activityNotRead: 0,
        activityOld: 0,
        oldestReadAt: null,
        monthlyCost: null,
        annualCost: null,
        unpricedSeats: 1,
      },
      {
        key: 'viewer',
        licenceTier: 'viewer',
        seats: 3,
        cap: 4,
        utilisation: 0.75,
        idleOver30: 2,
        idleOver60: 1,
        activityNotRead: 0,
        activityOld: 0,
        oldestReadAt: null,
        monthlyCost: 90,
        annualCost: 1080,
        unpricedSeats: 0,
      },
    ]);
  });

  it('groups by domain and cost centre, summing known costs and counting unpriced seats', () => {
    expect(
      summary.byDomain.map(r => [
        r.key,
        r.seats,
        r.monthlyCost,
        r.unpricedSeats,
      ]),
    ).toEqual([
      ['domain-alpha', 4, 215, 0],
      ['domain-beta', 2, 30, 1],
    ]);
    expect(
      summary.byCostCenter.map(r => [r.key, r.seats, r.monthlyCost]),
    ).toEqual([
      ['(none)', 1, null],
      ['cc-alpha', 4, 215],
      ['cc-beta', 1, 30],
    ]);
  });

  it('totals the whole instance', () => {
    expect(summary.totals).toMatchObject({
      seats: 6,
      idleOver30: 3,
      idleOver60: 2,
      activityNotRead: 0,
        activityOld: 0,
        oldestReadAt: null,
      monthlyCost: 245,
      annualCost: 2940,
      unpricedSeats: 1,
    });
  });

  it('ignores seats of unknown groups and of non-active statuses', () => {
    expect(
      summariseSeats(
        [
          m('missing', 1),
          { groupId: 'gA-v', idleDays: 1, status: 'departed' as const },
        ],
        groups,
        tiers,
      ).totals.seats,
    ).toBe(0);
  });
});

describe('summariseSeats at the edges', () => {
  it('rounds costs to cents instead of leaking float sums', () => {
    const cheap = { viewer: tier({ id: 'viewer', monthlyUnitCost: 0.1 }) };
    const s = summariseSeats(
      [m('gA-v', 1), m('gA-v', 1), m('gA-v', 1)],
      [groups[0]],
      cheap,
    );
    expect(s.totals.monthlyCost).toBe(0.3);
    expect(s.totals.annualCost).toBe(3.6);
    expect(s.byTier[0].monthlyCost).toBe(0.3);
  });

  it('lists every configured tier, with no seat, against its cap', () => {
    const s = summariseSeats([], groups, tiers);
    expect(s.byTier.map(r => [r.key, r.seats, r.cap])).toEqual([
      ['conversational_analytics', 0, null],
      ['developer', 0, null],
      ['standard', 0, null],
      ['viewer', 0, 4],
    ]);
    expect(s.byTier.find(r => r.key === 'viewer')!.utilisation).toBe(0);
  });

  it('counts a seat idle more than 30 (and 60) days, not at exactly 30 (and 60)', () => {
    const s = summariseSeats(
      [m('gA-v', 30), m('gA-v', 31), m('gA-v', 60), m('gA-v', 61)],
      [groups[0]],
      tiers,
    );
    expect([s.totals.idleOver30, s.totals.idleOver60]).toEqual([3, 1]);
  });
});

describe('summariseSeats per environment', () => {
  const two = [
    groups[0],
    group({ id: 'gE-d', env: 'env-b', roleTier: 'developer' }),
    group({ id: 'gE-s', env: 'env-b', roleTier: 'standard' }),
  ];
  it('breaks seats, idle seats and cost down by the environment of the group', () => {
    const s = summariseSeats(
      [m('gE-d', 70), m('gA-v', 1), m('gE-s', 31), m('missing', 1)],
      two,
      tiers,
    );
    expect(s.byEnvironment).toEqual([
      {
        key: 'env-a',
        seats: 1,
        idleOver30: 0,
        idleOver60: 0,
        activityNotRead: 0,
        activityOld: 0,
        oldestReadAt: null,
        monthlyCost: 30,
        annualCost: 360,
        unpricedSeats: 0,
      },
      {
        key: 'env-b',
        seats: 2,
        idleOver30: 2,
        idleOver60: 1,
        activityNotRead: 0,
        activityOld: 0,
        oldestReadAt: null,
        monthlyCost: 125,
        annualCost: 1500,
        unpricedSeats: 1,
      },
    ]);
  });
});
