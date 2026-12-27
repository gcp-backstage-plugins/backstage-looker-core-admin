### Added

- The `looker-sync` job runs on `schedule.syncCron`: it retries what waits, reads the groups, Looker and the directory,
  records the last activity of each seat and the drift findings, and records what it could not read as not read (#20).
- `sync.offboardDeparted` (default `false`), `sync.maxRemovalShare`, `sync.orphanGraceDays`, `sync.maxReadAgeDays`
  (default 2), `providers.lookerApi.activityQuery.fields.queryDate`.
- `GET /v1/admin/jobs` and `/v1/admin/jobs/{id}`: what each run did. Reporting gains `activityNotRead`; the CSV export
  gains `activityReadAt`, `activity` and `lastQueryAt`. A figure past `sync.maxReadAgeDays` says "old, last read on …".
  The summary gains the members without a seat, with their estimated cost.

### To do when you upgrade

- An additive migration runs at start. The job starts five minutes after the backend: with `providers.lookerApi.mode:
  live`, check `activityQuery` names your instance's System Activity fields (#20).
- Idle days are empty for a seat whose activity was never read (they were already empty before this job).
