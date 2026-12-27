### Added

- *Administration* on `/looker-core`: seats against the caps, cost by team and cost centre with CSV and JSON exports
  (`looker.reporting.read`); the waiting requests with cancel and "run now", drift and the searchable audit log
  (`looker.admin.read`, `looker.admin.manage`) (#26).
- `POST /v1/audit/search` (`looker.admin.read`): the audit search with its filters in the body.
- Figures that were not read are said "not read", never 0; totals say how many seats are not priced; members without a
  seat and the seats by environment are shown; "run now" shows what the run did, and *Drift* when it was last read.
- Optional `lookerCoreAdmin.currency`: a label said after the amounts.
