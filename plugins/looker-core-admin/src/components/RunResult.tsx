/** What a run of the scheduled read did, and above all what it could not read. */
import { Text } from '@backstage/ui';
import type {
  JobRunDto,
  LookerContext,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { plural } from './format';

export const SYNC_JOB = 'looker-sync';

const READ: Record<string, string> = {
  not_read: 'not read',
  not_configured: 'not configured',
  simulated: 'simulated, not the real one',
};

/** "2026-12-26 03:00 UTC" */
export const instant = (iso: string) =>
  `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

export function runLines(run: JobRunDto, context: LookerContext): string[] {
  const s = (run.summary ?? {}) as Record<string, any>;
  const name = (id: string) =>
    context.environments.find(e => e.id === id)?.name ?? id;
  const lines: string[] = [];
  if (s.retried !== undefined) {
    lines.push(
      `Retried ${plural(s.retried, 'approved request')}, served ${
        s.promoted ?? 0
      } from the waiting list.`,
    );
  }
  for (const env of s.environments ?? []) {
    const say = (what: string) => lines.push(`${name(env.env)}: ${what}`);
    if (env.groups?.notRead) {
      say(`${plural(env.groups.notRead, 'group')} not read`);
    }
    for (const [key, label] of [
      ['users', 'Looker users'],
      ['roles', 'Looker roles'],
      ['activity', 'activity'],
    ]) {
      if (READ[env[key]]) say(`${label} ${READ[env[key]]}`);
    }
    if (env.cut) say('cut short by its time limit');
  }
  for (const env of s.notReached ?? []) lines.push(`${name(env)}: not reached`);
  if (s.departed) {
    lines.push(`${plural(s.departed, 'account')} gone from the directory.`);
  }
  const first = (s.environments ?? []).reduce(
    (n: number, env: any) => n + (env.seats?.awaitingSecondReading ?? 0),
    0,
  );
  if (s.offboarding?.enabled && first) {
    lines.push(
      `${plural(
        first,
        'account',
      )} read as gone for the first time: removed if the next read says so again.`,
    );
  }
  if (s.offboarding?.skipped === 'directory_in_error') {
    lines.push(
      'No removal filed: the directory did not confirm too many accounts.',
    );
  }
  if (s.offboarding?.removalsFiled) {
    lines.push(`${plural(s.offboarding.removalsFiled, 'removal')} filed.`);
  }
  if (s.offboarding?.overCeiling) {
    lines.push(
      'No removal filed: too many departures in a day, look before acting.',
    );
  }
  if (s.reason) lines.push(`Not run: ${s.reason}.`);
  if (s.error) lines.push(`Error: ${s.error}.`);
  return lines;
}

export function RunResult(props: { run: JobRunDto; context: LookerContext }) {
  const lines = runLines(props.run, props.context);
  if (lines.length === 0) return null;
  return (
    <ul aria-label="Result of the run">
      {lines.map(line => (
        <li key={line}>
          <Text>{line}</Text>
        </li>
      ))}
    </ul>
  );
}
