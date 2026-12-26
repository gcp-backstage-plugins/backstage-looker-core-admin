### Added

- *Administration* on `/looker-core`: seats against the caps, cost by team and cost centre with CSV and JSON exports
  (`looker.reporting.read`); the waiting requests with cancel and "run now", drift and the searchable audit log
  (`looker.admin.read`, `looker.admin.manage`) (#26).
- `POST /v1/audit/search` (`looker.admin.read`): the audit search with its filters in the body.
