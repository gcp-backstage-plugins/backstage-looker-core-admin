import { AsyncLocalStorage } from 'node:async_hooks';
import type { TelemetryOrigin } from '@gcp-backstage/backstage-plugin-gcp-core-common';

const origin = new AsyncLocalStorage<TelemetryOrigin>();

/** Runs `fn` so that the outbound calls it makes are counted as a job's in the telemetry. */
export function asJob<R>(fn: () => Promise<R>): Promise<R> {
  return origin.run('JOB', fn);
}

/** Origin of the outbound call being made: a user's request unless a job says otherwise. */
export function callOrigin(): TelemetryOrigin {
  return origin.getStore() ?? 'UX';
}
