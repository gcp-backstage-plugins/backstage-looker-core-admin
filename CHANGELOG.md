# Changelog

For adopters. There is no release yet: you install a commit of `master` (README › Install), so changes are listed by
the date they reached `master` (UTC). Pending entries are in [changelog.d/](changelog.d/README.md).

## What to check when you upgrade

For the next recommended commit, on top of what each entry of [changelog.d/](changelog.d/README.md) says:

**New configuration keys go in the same deployment as the upgrade, never before**: the former version refuses a key it
does not know and does not start.

- **Departures are now taken back by default.** The seat of an account your directory says inactive is removed after
  two readings. To keep them only reported, as before, set `lookerCoreAdmin.sync.offboardDeparted: false`.
- **Seats never used now follow the idle rule**, counted from the day they were given, where the inactivity is on. To
  leave them alone, as before, set `lookerCoreAdmin.inactivity.reclaimNeverSignedIn: false`.
- **An idle seat is taken back only while a cap keeps a request waiting**: with no `seatCap` or `globalSeatCap`, none
  is.
- **Upgrade in shadow mode first** (`lookerCoreAdmin.shadowMode: true`): nothing is written to Google, and the job runs
  and the drift page show what would be. Read what shadow mode records and what is written once it is off
  ([guide](HOW_TO_INTEGRATE.md#when-shadow-mode-goes-off)).
- **E-mails about requests are on** once `gcpCore.notifications` is configured and shadow mode is off.
- **Three database migrations.** Going back to the former version needs the statements of the guide
  ([sync reads](HOW_TO_INTEGRATE.md#the-scheduled-sync), [e-mails](HOW_TO_INTEGRATE.md#e-mails),
  [inactivity](HOW_TO_INTEGRATE.md#inactive-seats)).
- **The pages use `@backstage/ui`**: your app imports `@backstage/ui/css/styles.css` once.
- **Taking over the people who already have access is offered, never automatic.**
- **No new permission.**

## 2026-12-25

### Added

- `POST /v1/requests/{id}/cancel` (`looker.admin.manage`, mandatory `reason`, audited) closes an approved grant or
  replacement (#78).
- `lookerCoreAdmin.governance.approvedGrantMaxAge`: days an approved grant may stay without the directory confirming
  its account before it is rejected as `TARGET_UNCONFIRMED` (#78).
- The drift engine reports a group member without a seat as `unseated_group_member`; no job feeds it yet. The
  `looker.request.fail` audit row says whether a seat was released (#78).
- Outbound Cloud Identity and directory calls are recorded in `looker_call_telemetry`, without addresses, and purged
  after 10 days by the scheduled task `looker-core-admin:telemetry-purge` (#79).
- `openapi.json` in the backend package describes the REST API (OpenAPI 3.1) (#79).
- `GET /v1/requests` filters by `env`, and `GET /v1/reporting/summary` breaks seats and cost down by environment
  (`byEnvironment`) (#73).

### Changed

- A request is validated in the same order for everybody: the address, the group, then, for the person themselves,
  the group manager or an administrator, the account. Every other request is validated when it is approved (#80).
- Who reads the reason of a request closed by the system depends on their role; other readers get `CLOSED_BY_SYSTEM`
  (#80, #84).
- A request closed after its add to the group was tried now takes the membership back, with a `revoke` request that is
  retried until written (#78).
- Shared foundation `gcp-core` moved to commit `7f3f283` (#74).
- Before an add, the account is looked up in the group instead of the group being listed. The group is still listed
  for your own groups client without `lookupMember`, and when an absence cannot be confirmed (groups over 1,000
  members). An account that is absent costs 3 reads in a small group and 13 in a group of 5,000 members: the gain is
  safety for an account known by another address, not fewer calls (#88).
- Shared foundation `gcp-core` moved to commit `dd90eec` (#88).

### Fixed

- A pending removal from a group dropped from the configuration is written and audited, no longer retried for ever
  (#78).
- While a removal that takes an add back is pending, a new grant for that account answers `409 REMOVAL_PENDING`; the
  removal is closed as `SUPERSEDED` if the account holds a seat (#78).
- A cancelled grant no longer leaves a member without a seat when a later grant was waiting (#84).
- A member who was in a managed group before their request is not removed when that request is closed after a failed
  add (#86).
- `GET /v1/audit` accepts `system:<job>` as the `actor` filter, and the response contract as a `requesterEmail`
  (#79, #84).

### To do when you upgrade

- Before you upgrade, list the approved `revoke` requests whose justification starts with `Undo of replacement`:
  `GET /api/looker-core-admin/v1/requests?scope=all&status=approved` (`looker.request.read` and `looker.admin.read`),
  the items whose `requestType` is `revoke`, or in the database of the plugin:

  ```sql
  SELECT target_email, group_id, justification FROM looker_access_requests
  WHERE request_type = 'revoke' AND status = 'approved' AND justification LIKE 'Undo of replacement %';
  ```

  They are still written after the upgrade: check those members and add back by hand anyone who should stay (#78,
  #86).
- An add tried before the upgrade was not recorded: it is taken back only if the plugin tries it again and first sees
  the account absent (#78, #86).
- Back the database up first: three additive migrations run at start. A version older than the database answers `503`
  on health and on every write; reads still answer `200` (#78, #86).
- Give the backend service account the right to list the members of each managed group (the group role `MANAGER`
  covers it, [IAM](docs/iam-permissions.md)). Without it, adds still work and nothing is ever taken back (#86).
- `approvedGrantMaxAge` is 7 days by default, counted from the last confirmation or else from the approval: an older
  approved grant that the directory answers for without confirming is rejected at the first sync run. Set `0` to keep
  approved grants waiting (#78).
- Check who holds `looker.admin.manage`: it now also cancels approved requests (#78).
- Know how to end a removal that keeps failing
  ([A removal that keeps failing](HOW_TO_INTEGRATE.md#a-removal-that-keeps-failing)) (#84).
- API clients: a request for somebody else, from a caller who is neither their group manager nor an administrator,
  answers `201` `pending_approval`; `POST /v1/requests/{id}/approve` may answer `409 TARGET_INACTIVE`,
  `409 ALREADY_MEMBER`, `409 DUPLICATE_REQUEST`, `409 REMOVAL_PENDING` or `503 UPSTREAM_UNAVAILABLE`
  and the request stays pending; `reason` may be `CLOSED_BY_SYSTEM` (#80).
- Move the `gcp-core` lines of your `resolutions` with the plugin's (#74).
- Keep the service account able to look up and list the members of each managed group
  ([IAM](docs/iam-permissions.md)). Check on a real group what Google answers for an account that is not a member, and
  for an alias: neither is documented (#88).
- A groups client of your own may offer `lookupMember`; without it the group is listed, as before (#88).
- Move the plugins of the suite you installed together: they pin gcp-core `dd90eec`, on every `gcp-core` line (#88).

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
