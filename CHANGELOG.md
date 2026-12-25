# Changelog

For adopters. There is no release yet: you install a commit of `master` (README › Install), so changes are listed by
the date they reached `master` (UTC). Pending entries are in [changelog.d/](changelog.d/README.md).

## 2026-12-25

### Added

- `GET /v1/requests` filters by `env`, and `GET /v1/reporting/summary` breaks seats and cost down by environment
  (`byEnvironment`) (#73).

### Changed

- Shared foundation `gcp-core` moved to commit `7f3f283` (#74).

### To do when you upgrade

- Move the `gcp-core` lines of your `resolutions` with the plugin's (#74).

## 2026-12-24

### Added

- Install from GitHub, pinned to a commit (#67).

### To do when you upgrade

- `gcp-core` moved to `1c2392f`, which brings `ldapts`: a Yarn age gate may need it pre-approved
  ([Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github)) (#67).

## 2026-12-22

### To do when you upgrade

- `gcp-core` 0.2.0: with `providers.cloudIdentity.mode: google` and shadow mode off, even on one environment only,
  set `gcpCore.shadowMode: false`, else every membership write is refused (`CONFIG_INVALID`). The requests stay
  `approved`: `POST /api/looker-core-admin/v1/admin/sync` retries them
  ([Phase 2](HOW_TO_INTEGRATE.md#phase-2-configure)) (#62).
- `gcp-core` also refuses an e-mail carried by more than one catalog `User` entity (#62).

## 2026-12-11

### Fixed

- A user refused because of the format of their catalog e-mail now leaves a line in the backend log (#50).

## 2026-12-09

### Added

- First version of the backend: REST API `/api/looker-core-admin/v1` for access requests and seats, engines,
  PostgreSQL store, Looker API client with a simulator, shadow mode. No page, scheduled job or Scaffolder action yet (#37).
