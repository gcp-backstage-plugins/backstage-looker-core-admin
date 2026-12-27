/**
 * How old the figures of a seat are (#20). Past `sync.maxReadAgeDays` they are said old, with the date of the last
 * good read, and are not counted as current.
 */

/** @public */
export type ActivityState = 'read' | 'old' | 'not_read';

/**
 * The days of query history Looker keeps: "the History table is truncated to the past 90 days of data"
 * (https://docs.cloud.google.com/looker/docs/usage-reports-with-system-activity-explores).
 *
 * @public
 */
export const LOOKER_HISTORY_DAYS = 90;

const DAY_MS = 86_400_000;

/** @public */
export function activityState(
  readAt: string | undefined,
  now: number,
  maxAgeDays: number,
): ActivityState {
  if (!readAt) return 'not_read';
  return now - Date.parse(readAt) > maxAgeDays * DAY_MS ? 'old' : 'read';
}

/** @public */
export function activityLabel(state: ActivityState, readAt?: string): string {
  if (state === 'old') return `old, last read on ${readAt?.slice(0, 10)}`;
  return state === 'read' ? 'read' : 'not read';
}

/**
 * No query is known of a seat old enough for one to have left the history: it is "older than the history", not "never".
 *
 * @public
 */
export function queriesOlderThanHistory(seat: {
  activityReadAt?: string;
  lastQueryAt?: string;
  provisionedAt: string;
}): boolean {
  const { activityReadAt, lastQueryAt, provisionedAt } = seat;
  if (!activityReadAt || lastQueryAt) return false;
  const held = Date.parse(activityReadAt) - Date.parse(provisionedAt);
  return held > LOOKER_HISTORY_DAYS * DAY_MS;
}
