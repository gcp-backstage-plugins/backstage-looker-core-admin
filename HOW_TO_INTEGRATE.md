# How to integrate backstage-looker-core-admin into your Backstage

The playbook a human or a coding agent follows **in the adopter's Backstage repository** (SUITE.md §6, public
contract). Each phase lists what to inspect, what to produce, and **what to stop and ask the operator about**. Never
guess a project id, a group address, a service account or a permission; never write a credential in a file, a PR or
a log.

Status: **pre-alpha**. The packages are not published yet; phases 4 to 6 become executable as the lots ship
([docs/LOTS.md](docs/LOTS.md)).

## Overview

1. Inspect (instances, authentication, groups, Backstage, catalog, CI).
2. Configure (`templates/app-config.example.yaml`, shadow mode on).
3. Grant IAM and Looker API access (`templates/terraform/`, `docs/iam-permissions.md`).
4. Wire the packages (`templates/backend-wiring.ts`, `templates/frontend-wiring.tsx`).
5. Register the Scaffolder templates (`templates/scaffolder/`).
6. Verify in shadow mode, then switch writes on.
7. Report upstream.

## Phase 1. Inspect

### 1.1 Looker (Google Cloud core) instances

- List the instances and their projects (one `environments[]` entry each): id, display name, project, HTTPS URL.
- Authentication method of each instance: Google OAuth, Workforce Identity Federation or SAML/OIDC. Group
  mirroring is documented for Google OAuth ([docs/iam-permissions.md](docs/iam-permissions.md)).
- Only Google OAuth instances are supported in v1: each environment declares `authentication: google-oauth`, and any
  other value (Workforce Identity Federation, SAML/OIDC) stops the backend at start. Only direct group memberships
  are mirrored (nested groups are out of scope). **Stop and ask** if an instance does not use Google OAuth: it cannot
  be managed by this version.

### 1.2 Google Groups

- Is there already one group per domain and tier? Who manages them? Are any users bound directly with
  `roles/looker.instanceUser` (they will show as drift)?
- **Stop and ask** for the list of managed groups, their managers and seat caps; never create groups on your own.

### 1.3 Backstage

- Backstage release (`backstage.json`), New Backend System in use, PostgreSQL as the database (required), permission
  framework enabled, Scaffolder installed.
- **Stop and ask** if the backend still uses the legacy system: this plugin supports the New Backend System only.

### 1.4 Catalog

- How teams and domains are modelled (`Group`, `Domain`); where to put the `looker-core.io/managed-groups` or
  `looker-core.io/domain` annotations (`templates/catalog-entities.example.yaml`).
- Every `User` entity needs `spec.profile.email`: the plugin identifies the signed-in user by that e-mail (through
  `gcp-core`), and a user without one cannot use the API. **Stop and ask** if users are not ingested with their e-mail.
  Each `User` entity needs its own address: gcp-core refuses ambiguous user resolution (`UNAUTHENTICATED`) when more
  than one `User` entity carries the signed-in user's e-mail.

### 1.5 CI platform

- GitHub Actions or GitLab CI; whether Workload Identity Federation is set up for the deployer.

## Phase 2. Configure

- Copy the `lookerCoreAdmin` section of `templates/app-config.example.yaml` into your app-config, keep
  `shadowMode: true` and `providers.*.mode: simulated` first, then switch each provider on as its access exists.
- Secrets only through environment variables (`${LOOKER_API_CLIENT_ID}`, `${LOOKER_API_CLIENT_SECRET}`).
- **Stop and ask** for unit costs (contract prices), approvers, and whether group managers may approve each tier
  (`managerCanApprove`; off by default for Developer seats). A requester never approves their own request.
- **Stop and ask** for the e-mail domains whose accounts may receive a seat (`governance.allowedUserEmailDomains`,
  e.g. your company domains); leave it empty only if the directory alone should decide. A request for someone else
  goes to the approvers, even on a pre-approved group, unless the group manager or an admin files it.
- Every e-mail of the section (approvers, group and manager addresses) must be one gcp-core's Cloud Identity client
  accepts: the suite's e-mail format (gcp-core `isValidEmail`: no quoted local part, no `!#$&*/=?^{|}~`, at most 64
  characters before the `@`, starting and ending with a letter, digit or `_`) and no apostrophe, quote or backslash
  (the client puts the address in a CEL string); any other value stops the backend at start. The API refuses a
  request target in another format with `400 INVALID_REQUEST`. A Cloud Identity write that gcp-core still refuses for
  good (`INVALID_REQUEST`, e.g. an address stored before the stricter format) ends the request as `failed` (reason
  `TARGET_REFUSED`, audited once as `looker.request.fail`, logged as a warning) instead of retrying it for ever, and
  releases its seat to the head of the queue in the same transaction. A refused add releases the seat it reserved. A
  refused removal (revoke) releases the seat too, but the account may still be in the group: remove the member from
  the group by hand (the warning names the request); until then the seat count no longer matches the group. In a
  replacement, a refused removal of the outgoing user (or a refused undo of the incoming `add`) ends that removal
  request the same way; the replacement keeps its own outcome.
- Tiers: the example ships the three official user types; Conversational Analytics is not one, so a
  `conversational_analytics` tier, if you want it, is your own tier with `licenceTier` set to the licence it counts
  against.
- With `providers.lookerApi.mode: live`, set `providers.lookerApi.activityQuery` (System Activity view and the four
  fields of your instance): the defaults are the simulator's names and the backend refuses them live. **Stop and
  ask** for these names if nobody has checked them on the instance. If the API user cannot read role permission sets,
  set `roleTierFallback` (Looker role name -> `developer`, `standard` or `viewer`).
- Leaving shadow mode needs real providers, checked at start: `shadowMode: false` with
  `providers.cloudIdentity.mode: simulated`, or with `google` while `gcpCore.clients.mode` is `simulated`, stops the
  backend; so does `providers.directory.mode` `catalog` or `gcp-core` without the matching `gcpCore.directory.mode`,
  and a `simulated` directory with live writes, in every environment. Switch `providers.cloudIdentity.mode`,
  `providers.directory.mode` and the `gcpCore` modes together, then `shadowMode`.
- Writes through gcp-core's Cloud Identity client have a second switch: `gcpCore.shadowMode`, `true` by default even
  without a `gcpCore` block. Set `gcpCore.shadowMode: false` together with the plugin's `shadowMode: false`.
  **Upgrade note** (gcp-core 0.2.0): a deployment already live with `providers.cloudIdentity.mode: google` must set
  it when it upgrades. Otherwise every membership write is refused with `CONFIG_INVALID`: nothing is sent, the audit
  row says `failed`, the request stays `approved`. After aligning the switches, run the sync job ("Run now") to retry those requests.
  This also applies when only one environment has `shadowMode: false`. The backend still starts. Pin gcp-core and
  this plugin together.
- With `providers.directory.mode: gcp-core` and gcp-core's `http` directory, list your directory's leaver values in
  gcp-core's `inactiveValues` (gcp-core `HOW_TO_INTEGRATE.md`): a status in neither list is `unknown`, never
  `inactive`, so a request for that account is refused as "directory unavailable" and an approved grant waits instead
  of being rejected as `TARGET_INACTIVE`.

## Phase 3. IAM and Looker API access

- Apply `templates/terraform/` with the CI templates (`templates/ci/github/` or `templates/ci/gitlab/`), keyless.
- In each Looker instance, create the read-only API service account and its role
  ([docs/iam-permissions.md](docs/iam-permissions.md)).
- **Stop and ask** before granting anything broader than that document lists.

## Phase 4. Wire the packages

Follow `templates/backend-wiring.ts` and `templates/frontend-wiring.tsx`.

## Phase 5. Register the Scaffolder templates

Register `templates/scaffolder/*/template.yaml` as catalog locations, and set `spec.owner`.

## Phase 6. Verify

- The backend starts and logs `lookerCoreAdmin: <n> environment(s), shadow mode on`. An invalid section stops the
  start: each problem is logged as `<key path>: <message>` (never the value), for example
  `lookerCoreAdmin.environments[0].lookerBaseUrl: must be an absolute HTTPS URL`. A missing section only logs a warning.
- `GET /api/looker-core-admin/v1/health` answers `{ "status": "ok" }`. If the plugin's database migrations fail, the
  backend still starts, logs `lookerCoreAdmin: database migrations failed (<error class>)`, health answers `503`
  `{ "status": "degraded" }` and every write route answers `503`: fix the database (PostgreSQL, rights to create
  tables) and restart.
- Grant the Backstage permissions of [docs/iam-permissions.md](docs/iam-permissions.md#backstage-permissions) in your
  permission policy, then call `GET /api/looker-core-admin/v1/me` signed in: it returns your e-mail.
- In shadow mode, compare the seat counts, drift findings and idle lists with Looker's Users page; only then set
  `shadowMode: false` (and `gcpCore.shadowMode: false`, Phase 2).

## Phase 7. Report upstream

**Upstream first** (SUITE.md §7): every problem, missing hook or hard-coded value met while integrating is reported
in this repository (Fork change, bug or feature form) **before** any local patch. A local patch without an upstream
issue is a defect of the integration. Keep the report public-safe (no company name, project id, group address or
URL).
