### Added

- `POST /v1/requests/{id}/cancel` (`looker.admin.manage`, mandatory `reason`, audited) closes an approved grant or replacement (#39).
- `lookerCoreAdmin.governance.approvedGrantMaxAge`: days an approved grant may stay without the directory confirming
  its account before it is rejected as `TARGET_UNCONFIRMED` (#39).

### Fixed

- A pending removal from a group dropped from the configuration is written and audited, no longer retried for ever
  (#39).

### To do when you upgrade

- An additive migration (`looker_access_requests.confirmed_at`) runs at start (#39).
- The age limit defaults to 7 days: set `approvedGrantMaxAge: 0` to keep approved grants waiting for ever (#39).
