/** Figures as they are given: what was not read is never a zero, a total that leaves seats out says so. */
import type { SummaryResponse } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { plural } from './format';

export type SeatRow = SummaryResponse['byDomain'][number];

/** Seats whose last activity was not read, or read too long ago to count. */
export const unknownSeats = (r: SeatRow) =>
  (r.activityNotRead ?? 0) + (r.activityOld ?? 0);

const nothingRead = (r: SeatRow) => r.seats > 0 && unknownSeats(r) >= r.seats;

export function idle(r: SeatRow, key: 'idleOver30' | 'idleOver60') {
  if (nothingRead(r)) return 'Not read';
  const unknown = unknownSeats(r);
  return unknown ? `${r[key]} (${unknown} not read or old)` : r[key];
}

/** An amount with the configured currency label, if any. */
export const money = (value: number | null, currency?: string) => {
  if (value === null) return 'Not priced';
  return currency ? `${value} ${currency}` : String(value);
};

export function cost(
  value: number | null,
  unpriced: number,
  currency?: string,
) {
  const said = money(value, currency);
  return value !== null && unpriced > 0
    ? `${said} (${plural(unpriced, 'seat')} not priced)`
    : said;
}

/** The summary as exported: a count nothing was read for is said so, not given as 0. */
export function exported(summary: SummaryResponse, currency?: string) {
  const row = <T extends SeatRow>(r: T) =>
    nothingRead(r)
      ? { ...r, idleOver30: 'not read', idleOver60: 'not read' }
      : r;
  return {
    currency,
    ...summary,
    totals: row(summary.totals),
    byTier: summary.byTier.map(row),
    byDomain: summary.byDomain.map(row),
    byCostCenter: summary.byCostCenter.map(row),
    byEnvironment: summary.byEnvironment?.map(row),
  };
}
