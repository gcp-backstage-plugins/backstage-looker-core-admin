### Added

- Outbound Cloud Identity and directory calls are recorded in `looker_call_telemetry` (no address), purged after 10
  days by the scheduled task `looker-core-admin:telemetry-purge` (#14).
- `openapi.json` in the backend package describes the REST API (OpenAPI 3.1), generated from the Zod contracts.

### Fixed

- The response contract accepts `system:<job>` as the `requesterEmail` of a removal a job files (#14).
