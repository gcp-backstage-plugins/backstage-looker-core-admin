import type { LoggerService } from '@backstage/backend-plugin-api';
import { withAdvisoryLock } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Knex } from 'knex';
import type { JobRun, LookerStore } from '../database/LookerStore';
import { asJob } from './callOrigin';

/** What a job did; `error` marks a run that must not count as a success. */
export interface JobResult {
  summary: Record<string, unknown>;
  error?: string;
}

export interface JobContext {
  knex: Knex;
  store: LookerStore;
  logger: LoggerService;
}

/** The lock a run of a job holds while it works. */
export const jobLock = (job: string) => `looker-core-admin:job:${job}`;

/**
 * Starts a run of a job: its row in `job_runs` at once, then the work under the job's advisory lock, so that one
 * runs at a time across instances. `done` settles when the outcome is recorded; it never rejects.
 */
export async function startJob(
  o: JobContext,
  job: string,
  trigger: JobRun['trigger'],
  actor: string | undefined,
  work: () => Promise<JobResult>,
): Promise<{ jobRunId: string; done: Promise<void> }> {
  const jobRunId = await o.store.startJobRun(job, trigger, actor);
  const run = async () => {
    try {
      const locked = await withAdvisoryLock(o.knex, jobLock(job), async () => {
        await o.store.closeInterruptedRuns(job, jobRunId);
        return work();
      });
      if (!locked.acquired) {
        await o.store.finishJobRun(jobRunId, 'skipped', {
          reason: 'another run is active',
        });
        return;
      }
      const { summary, error } = locked.result;
      await o.store.finishJobRun(
        jobRunId,
        error ? 'failed' : 'succeeded',
        error ? { ...summary, error } : summary,
      );
    } catch (e) {
      const name = e instanceof Error ? e.name : 'unknown error';
      o.logger.error(`Job ${job} ${jobRunId} failed: ${name}`);
      await o.store
        .finishJobRun(jobRunId, 'failed', { error: name })
        .catch(() => undefined);
    }
  };
  return { jobRunId, done: asJob(run) };
}
