import { day } from './format';

/** What the server says of a seat's activity; a figure that was not read is never given as none. */
export interface SeatActivity {
  activity?: string;
  activityLabel?: string;
  lastLoginAt?: string | null;
  lastQueryAt?: string | null;
  lastQueryOlderThanHistory?: boolean;
}

/** The later of the last sign-in and the last query, or why there is none. */
export function lastActivity(seat: SeatActivity): string {
  if (!seat.activity || seat.activity === 'not_read') return 'Not read';
  const last = [seat.lastLoginAt, seat.lastQueryAt]
    .filter((d): d is string => !!d)
    .sort()
    .pop();
  const none = seat.lastQueryOlderThanHistory
    ? 'Older than the history'
    : 'None known';
  const known = last ? day(last) : none;
  return seat.activity === 'old' ? `${known} (${seat.activityLabel})` : known;
}
