# Operator decisions

The operator's **standing** decisions, read by every agent before it acts. Only rows `in force` bind. A decision
given in a comment or in chat is not one until it is recorded here: the agent that receives it adds the row in its
next commit, quotes the source (link, date), and until then says "recorded: not yet". A new decision that contradicts
one in force names it: the old row becomes `replaced by <date>` (a freeze that ends: `lifted <date>`), so a scope key
has at most one row `in force` (`.harness/scripts/decisions-check.py`, run by the docs job; delete this file to
switch the rule off).

Newest first. Scope key: short and stable (`children.max`, `merge.policy`). One sentence per decision. Status:
`in force`, `replaced by <date>` or `lifted <date>`. Not here: architecture decisions (`docs/adr/`) and one-off
answers that are not standing rules.

| Date | Scope key | Decision | Source | Status |
|---|---|---|---|---|
| 2026-12-30 | `looker.adopt.existing` | The people who already have access are taken over, now: an administrator sees the list, confirms, and each person receives a seat; nothing is written at Google; it also works in shadow mode (#112). "As for GCA: the source of truth at the activation is GCP, not git. Everything must be backported into git." | Operator, decision sheet of 2026-12-28, read on 2026-12-30 (comment on #112) | in force |
| 2026-12-30 | `looker.inactivity.reclaim` | The seat of an inactive person is taken back only when the cap of seats is reached and somebody is waiting for a seat: nothing as long as the cap is not reached (#21). | Operator, decision sheet of 2026-12-28, read on 2026-12-30 (comment on #21) | in force |
| 2026-12-30 | `looker.sync.offboarding` | The seat of somebody who has left is taken back, not only reported (#20). | Operator, decision sheet of 2026-12-28, read on 2026-12-30 (comments on #20 and #21) | in force |
| 2026-12-30 | `looker.requests.removal` | A withdrawn request has its own status, and somebody whose access is removed by another person is told (#17). | Operator, decision sheet of 2026-12-28, read on 2026-12-30 (comment on #17) | in force |
| 2026-12-30 | `looker.reporting.members` | The group manager and administrators see the members of a group; the other permitted roles see only the figures (#26, #27). | Operator, decision sheet of 2026-12-28, read on 2026-12-30 (comment on #17) | in force |
| 2026-12-30 | `looker.cost.currency` | The currency is an optional label (#26, #27). | Operator, decision sheet of 2026-12-28, read on 2026-12-30 (comment on #17) | in force |
| 2026-12-30 | `deps.age-gate` | The age gate goes down to 3 days for the less severe and 24 hours for the most severe advisories; and as long as no live version has been delivered to the first adopter, no delay is applied. How it is applied (the agents' way, not the owner's words): until the first live version, no waiting; a version that is needed is let through at once by its exact number in `npmPreapprovedPackages`, and the gate stays in `.yarnrc.yml` because the security check requires it. | Operator, 2026-12-30 (orchestrator relay) | in force |
| 2026-12-25 | `groups.manager-email-visibility` | The e-mail address of a group's manager stays visible to every signed-in user in the list of groups (`GET /v1/groups`); no code change. | Operator, decision sheet of 2026-12-25, question 20 | in force |
| 2026-12-23 | `deps.ldapts` | The 7-day age gate is waived for `ldapts@9.3.11` only, the transitive dependency of `gcp-core-node` at the pinned commit; the exception in `.yarnrc.yml` is removed after 2026-12-29 (#72), and the gate stays on for everything else. Reason: the gcp-core pin that the sibling plugins use (`1c2392f`) needs it. The exception has ended: the version cleared the gate on 2026-12-29 at 21:46 UTC and the entry was removed on 2026-12-30 (#72). | Operator, 2026-12-23 (orchestrator relay; same key in gcp-core's `docs/DECISIONS.md`) | in force |
| 2026-12-09 | `deps.audit` | Suite rule G5, amended (gcp-backstage-plugins/backstage-gcp-core#47; the same row in every suite repository): advisories of development dependencies and low and moderate advisories count, so `scripts/yarn-audit.sh`, the same script in every repository, audits every environment from severity low (`--environment all --severity low --no-deprecations`; a deprecation notice is not an advisory). An advisory is fixed with a root resolution, identical in every repository, when a fixed version exists inside the range its dependents declare and has cleared the 7-day age gate; each resolution is checked against its advisory and removed at the next Backstage bump: `ws` ^8.23.0; `websocket-driver` ^0.8.3 (exempted from the age gate by the operator from 2026-12-07 until it cleared it on 2026-12-08; no pre-approval left in `.yarnrc.yml`); `tar` ^7.5.24 (1251118); `minimatch@npm:^11.0.1` and `minimatch@npm:^11.0.5` to ^11.0.10 (1251593); `prismjs` ^1.30.0 (1105770: `refractor` 3.6.0 declares ~1.27.0 but loads only `prismjs/components/prism-core`, whose only change from 1.27.0 to 1.30.0 is the one-line fix of the advisory; type check, tests and build pass). Otherwise the advisory is a dated exception, ignored by its ID in `scripts/yarn-audit.sh`, dismissed in Dependabot with this reason, re-checked and removed at the next Backstage bump: the tar advisories fixed only in tar 8 (risk accepted on 2026-12-06, 1251785 and 1251786 added on 2026-12-08: tar 8 breaks Backstage's URL reader, which requires tar ^7; the Dependabot tar alerts are dismissed as tolerable risk and reopened at the Backstage bump to tar 8, gcp-backstage-plugins/backstage-gcp-core#37); and, from 2026-12-09, the advisories with no fixed version inside the declared range: `elliptic` <= 6.6.1 (1112030, no fixed version; bundler polyfills `browserify-sign` and `create-ecdh`), `glob` 7, 8, 10 and 13 (1250742, 1250818, fixed only in 14.0.6; build and test tooling), `minimatch` 9 and 10 (1244623, 1251034, fixed only in 11; build and test tooling), `uuid` 3, 8, 9 and 10 (1119441, fixed only in 11.1.1; every caller uses `v4()` without a buffer, the flaw is in v3, v5 and v6 with `buf`), `@octokit/request` 6, `@octokit/request-error` 3 and `@octokit/plugin-paginate-rest` 6 (1112248, 1102256, 1102898, fixed only in later majors; `@octokit/rest` ^19 declared by `@backstage/integration` and `@backstage/backend-defaults`), `i18next` 22 (1250194, fixed only in 26.3.4; `@backstage/core-app-api` declares ^22.4.15 and loads translation resources from code), and, from 2026-12-10, `css-what` 6 (1252497, 1252498, 1252499, fixed only in 8.1.0, an ES module outside the ^6 that `css-select` 4 declares, through `renderkid` and `svgo`; build tooling of the Backstage CLI). Amended on 2026-12-25: `domutils` 2 (1254456, 1254458, 1254459, 1254460, 1254538; fixed only in 4.1.0, an ES module outside the ^2 that `css-select` 4 and `htmlparser2` 6 declare, through `renderkid` and `svgo`) is accepted until 2027-01-31 or the next Backstage bump, whichever comes first (only build tools pull it, adopters do not install it); `tar` <= 7.5.24 (1253684, GHSA-9239-v992-p74f) is the renumbered 1251643 already accepted, listed under its new ID only, on the terms of the tar advisories above. `glob` 1251594 is no longer reported by the registry (2026-12-25) and is no longer ignored. `mysql2` (1253786) needed no resolution: a lockfile refresh inside ^3.0.0 reaches the fixed version. Applied on 2026-12-30, with no new exception: `node-forge` ^1.6.0 and `minimatch` ^11.0.25 by root resolution, identical in every repository. | Operator, 2026-12-06 (gcp-backstage-plugins/backstage-gcp-core#26), 2026-12-08, 2026-12-09 and 2026-12-10 (gcp-backstage-plugins/backstage-gcp-core#47); Operator, decision sheet of 2026-12-25, question 6 | in force |
| 2026-12-07 | `deps.audit` | Suite rule G5 (backstage-gcp-core `docs/DECISIONS.md` › `deps.audit`, restated here; replaces `deps.audit-resolutions`, whose `tar` >= 8.0.2 broke the rule): transitive advisories are handled once for the suite with identical root `resolutions`, each version checked against its advisory and removed at the next Backstage bump: `ws` ^8.23.0; `websocket-driver` ^0.8.3 (version 0.8.3 was exempted from the 7-day age gate by the operator from 2026-12-07 until it cleared the gate on 2026-12-08; no pre-approval left in `.yarnrc.yml`); `tar` ^7.5.24 with a dated exception in `scripts/yarn-audit.sh` (advisories 1251785 and 1251786 added by operator decision of 2026-12-08) for the tar advisories fixed only in tar 8 (risk accepted by the operator: tar 8 breaks Backstage's URL reader), removed when Backstage moves to tar 8 (gcp-backstage-plugins/backstage-gcp-core#37). | Operator, session of 2026-12-06 (suite rule G5, gcp-backstage-plugins/backstage-gcp-core#26); alignment ordered by the orchestrator session of 2026-12-07 | replaced by 2026-12-09 |
| 2026-12-07 | `merge.g2-conditions` | G2: a PR merges only when (1) the adversarial review verdict is APPROVED, (2) CI is green, (3) no review thread (CodeRabbit or human) is unresolved: each is fixed in the PR, or answered with a justification or a follow-up issue link, then resolved, and (4) the issues the PR closes (`Closes #n`) and the security issues are closed; other deferred findings stay open with a label and a link. | Operator, orchestrator session of 2026-12-07 | in force |
| 2026-12-07 | `looker.approved-grant-max-age` | An approved grant the directory never confirms is rejected by the system as `TARGET_UNCONFIRMED` after `lookerCoreAdmin.governance.approvedGrantMaxAge` (default 7 days, `0` = never), with an audit row, the seat freed and the head of the queue promoted; an admin route `POST /v1/requests/{id}/cancel` (`looker.admin.manage`, mandatory reason, audited) cancels one; an approved revoke on a group removed from configuration is audited and executed; issue #39 (to implement in a lot). | Operator, orchestrator session of 2026-12-07 (issue #39) | in force |
| 2026-12-07 | `looker.email-format` | Request and configuration e-mails follow the suite's one format (gcp-core `isValidEmail`, and no quote, apostrophe or backslash, which gcp-core's Cloud Identity client refuses; amended 2026-12-08 after the second delta review): a request target or replacement address in another format is refused with `400 INVALID_REQUEST` at creation, and a configuration e-mail (approver, group, manager) in another format stops the start. A Cloud Identity add that gcp-core refuses for good (`INVALID_REQUEST`) is terminal: the request becomes `failed` (reason `TARGET_REFUSED`), the seat it reserved is released to the queue, and `looker.request.fail` is audited. A removal that gcp-core refuses for good is terminal too (operator decision of 2026-12-09): the revoke becomes `failed` (reason `TARGET_REFUSED`), audited once, never retried, and its seat is released to the queue in the same transaction, although the account may still be in the group: it is removed by hand, and the seat count does not match the group until then. A write done whose audit row was lost (`AuditAfterWriteError`) counts as executed, never retried. | Operator, orchestrator sessions of 2026-12-07 and 2026-12-09 (delta reviews of PR #37) | in force |
| 2026-12-07 | `demo.zero-cloud` | Option 1: the zero-cloud demo stops at `approved` and the documentation says so (shadow audit rows show what would be written); a `demo.simulatedWrites` key (refused in production) comes later in #28 only if the demo needs the full lifecycle; issue #28 (to implement in a lot). | Operator, orchestrator session of 2026-12-07 (issue #28) | in force |
| 2026-12-07 | `packages.scope` | npm scope `@gcp-backstage` (the suite's organization `gcp-backstage-plugins`), packages `@gcp-backstage/backstage-plugin-looker-core-admin`, its `-backend` and `-common` packages, and `@gcp-backstage/backstage-plugin-scaffolder-backend-module-looker-core-admin`; gcp-core is consumed as `@gcp-backstage/backstage-plugin-gcp-core-*`; replaces D4. | Operator, orchestrator session of 2026-12-07; ADR 0001 | in force |
| 2026-12-06 | `mode.proxy` | Keep `mode: proxy` (external control plane) refused at start; the authentication model of that mode is decided when an adopter needs it. | Operator, 2026-12-06, gcp-backstage-plugins/backstage-looker-core-admin#34 comment | in force |
| 2026-12-06 | `queue.order` | A freed seat goes to the request that entered the waitlist first (queue entry time, `queued_at`), not the oldest request; requests queued before the column existed keep their creation time as entry time; issue #38. | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `deps.audit-resolutions` | G5: targeted root `resolutions` to the fixed versions of `tar`, `ws` (>= 8.23.0) and `websocket-driver` (>= 0.8.3, ^0.8.2 until 0.8.3 clears the 7-day age gate on 2026-12-08), identical in every repository of the suite and removed at the next Backstage bump; issue #36, suite issue gcp-backstage-plugins/backstage-gcp-core#26. | Operator, session of 2026-12-06 | replaced by 2026-12-07 |
| 2026-12-06 | `looker.authentication` | Only Looker instances that sign in with Google OAuth are supported in v1: `environments[].authentication` must be `google-oauth`, any other method (Workforce Identity Federation, SAML/OIDC) is refused at start; nested groups are out of scope (only direct memberships are mirrored); issue #33. | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `looker.activity-query` | The `system__activity` view and field names are a constant (`DEFAULT_ACTIVITY_QUERY`, the simulator's names) overridable by configuration (`providers.lookerApi.activityQuery`), required with a live Looker API; issue #32. | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `looker.api-user` | The Looker API user is read-only; when it cannot read role permission sets, the configuration fallback `roleTierFallback` (role name -> licence tier) names the tier, raising and never lowering the tier the permissions give; issue #31. | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `tiers.official` | Default tiers are the three official Looker (Google Cloud core) user types (`developer`, `standard`, `viewer`); Conversational Analytics is an optional adopter tier mapped to a licence tier; ADR 0002, issue #30. | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `spec.suite-alignment` | ADR 0003 accepted: follow SUITE.md where the spec differs (`shadowMode` with `dryRun` kept as a deprecated alias, PostgreSQL 16 only, `simulated` provider modes, `looker_audit_log` with the suite columns, adopter kit under `templates/`); issue #29. | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `suite.core-shape` | D2: the shared foundation `gcp-core` is a service (`gcpCoreServiceRef`) plus libraries, not a plugin; Cloud Identity groups, directory, notifications, shadow write boundary, advisory lock, CSV and the React kit come from it; the Looker API 4.0 client stays in this repository. | Operator, session of 2026-12-06 (SUITE.md §4); ADR 0001 | in force |
| 2026-12-06 | `packages.scope` | D4: npm scope `@belayline`, packages `@belayline/backstage-plugin-looker-core-admin`, its `-backend` and `-common` packages, and `@belayline/backstage-plugin-scaffolder-backend-module-looker-core-admin`. | Operator, session of 2026-12-06 (SUITE.md §2); ADR 0001 | replaced by 2026-12-07 |
| 2026-12-06 | `packages.publication` | D5: until npm publication, `gcp-core` packages are consumed through a Yarn 4 git dependency pinned to a commit; a bump of that commit is a normal change. | Operator, session of 2026-12-06 (SUITE.md §2) | in force |
| 2026-12-06 | `adopter.integration` | D12: the repository ships a public adopter contract changed backward compatibly: `HOW_TO_INTEGRATE.md` (ending with "report upstream"), `templates/app-config.example.yaml`, backend and frontend wiring templates, Terraform IAM, GitLab and GitHub CI templates, `docs/iam-permissions.md`, plus the three Scaffolder templates of the spec. | Operator, session of 2026-12-06 (SUITE.md §6) | in force |
| 2026-12-06 | `fork.upstream-issues` | Q8: forks record `Upstream issues: ask`; a problem, missing hook or hard-coded value found while integrating is reported upstream before any local patch (upstream first). | Operator, session of 2026-12-06 (SUITE.md §7) | in force |
| 2026-12-06 | `writes.shadow-default` | Every external write (Cloud Identity membership add or remove, reclamation) goes through the shadow write boundary; shadow mode is the default of the example configuration (`lookerCoreAdmin.shadowMode: true`) and a skipped write is logged and audited as `shadow_skip`. | Operator, session of 2026-12-06 (SUITE.md §5) | in force |
| 2026-12-06 | `platform.targets` | Backstage 1.57.4, Node 24 or 26 (`engines` in `package.json`), New Backend System only, new frontend system plus a legacy export, PostgreSQL 16 for runtime and tests (never SQLite). | Operator, session of 2026-12-06 (SUITE.md §3) | in force |
| 2026-12-06 | `repo.genericity` | No company-specific value in the repository: no company, person, domain (except `example.com` / `.test` placeholders in tests and docs), project id, instance URL, cost centre or group address; every such value is configuration overridden by the adopter's YAML. | Operator, session of 2026-12-06 (common brief, hard rules); ADR 0004 | in force |

## Proposed, awaiting the operator

Deviations from the spec that an agent proposes (each with its ADR and a `status: needs-decision` issue). They do not
bind until the operator accepts them; the accepted one moves to the table above as `in force`. Kept outside the
table because `.harness/scripts/decisions-check.py` knows no `proposed` status.

- `looker.team.members` (#27, proposed 2026-12-27): on a team's catalog page, the members' addresses and activity are
  shown to the manager of the group and to who reads or manages the administration; a reporting reader sees figures
  only; a replacement is offered to the manager or an administrator who has `looker.user.replace`.
- `looker.costs.currency` (#27, proposed 2026-12-27): an optional label `currency` said after the amounts; nothing is
  converted, and no label is assumed.
- `looker.approvals.tier-seats` (#24, proposed 2026-12-27): a group manager sees the seats taken by the whole tier
  only when the tier has a cap; default approvers and administrators always do. A cap of 0 is no cap.
- `looker.request.withdraw` (#24, proposed 2026-12-26): a requester, or the account asked for, may withdraw a request
  still waiting for an approver or a seat; it ends in its own status `withdrawn` (not `rejected`), with no decider, and
  counts in no figure of what waits or was refused.
- `looker.request.who-decides` (#24, proposed 2026-12-27): the requester reads who may decide their waiting request,
  by role: the manager of the group, with their address, or a default approver when the tier lets the manager decide;
  else "A default approver".
- `looker.sync.offboarding.guards` (#20, proposed 2026-12-26, amended 2026-12-30): `sync.offboardDeparted` is `true`
  by default and can be turned off; a seat is removed after two readings in a row, at two runs, say its account is
  inactive, the second at least an hour after the first; the departures of 24 hours may not pass 10 % of the seats of one environment or of all seats, three a day
  always passing; nothing is removed on a run cut by its time, nor when the directory cannot confirm more than a fifth
  of the holders (and more than one). An account the directory cannot confirm, or does not know, is never removed. In shadow mode nothing is filed, and all of
  this is looked at again before every write of a departure.
- `looker.adopt.choices` (#112, proposed 2026-12-30): direct members only; nested groups, service accounts, accounts
  outside the domains, inactive or unknown in the directory, or with an open request are listed and get no seat; one
  person in several groups gets a seat in each; a cap already passed removes nobody; idle days count from the day of the
  import; no e-mail; the import can be undone. Open: what "backported into git" means here, since the plugin keeps
  nothing in Git.
- `looker.inactivity.over-cap` (#21, proposed 2026-12-30, **open question for the owner**): while a cap is below the
  seats held, no seat is taken back, however many wait; the administration page and who waits are told. Open: should
  seats be taken back to come down to the cap, and serve who waits?
- `looker.sync.offboarding.first-upgrade` (#20, proposed 2026-12-30, **open question for the owner**): at the first
  upgrade, departures over the ceiling of a day are not removed at all and each run is recorded as failed until an
  administrator raises `sync.maxRemovalShare` or removes them. Open: how a large backlog of departures should be taken
  back.
- `looker.removal.by-hand` (#124, proposed 2026-12-30): an account out of its group while its removal waits is put
  back only when it is active and the plugin had sent a removal; when the plugin never sent one, somebody else took it
  out, so it is not put back: the removal is recorded and the administrators are told. The plugin knows that it asked
  from an audit row written before each removal is sent, so a process stopped in the middle of a call is still counted. Somebody who has left is never
  put back.
- `looker.sync.members` (#20, proposed 2026-12-26): the sync creates no seat for a group member without one; it
  reports them, and the reporting summary gives their number and estimated cost beside the seats. Otherwise a member
  who was there before the plugin would become reclaimable.
- `looker.sync.read-age` (#20, proposed 2026-12-26): a seat's figures not read for more than 2 days
  (`sync.maxReadAgeDays`) are said old, with the date of the last good read, and are not counted as current.
- `looker.notifications` (#17, proposed 2026-12-27): e-mails on eight events, all on by default, none in shadow mode.
  A request waiting for a decision goes to the default approvers and, where the tier allows it, the group manager, not
  to holders of the permission alone (no address list) nor to the requester; the others go to the requester and the
  account asked for. A rule's approval and a replacement count as approved; a seat removed by a replacement or by somebody else
  is told to the person (decided on the cause of the removal, kept with it, whoever writes it; a removal for
  inactivity too, its only e-mail then), one's own removal, a take-back, the offboarding of a departed account and a failed removal to nobody;
  whoever was told "no access yet" is told when it is there; no justification and no system code in an e-mail; a
  message and its address are deleted after 30 days, once its request is closed.
- `looker.inactivity` (#21, proposed 2026-12-27): off by default; what `looker.inactivity.reclaim` (in force) leaves open: a seat
  is taken back only when that removal lets a waiting request in (never more than wait; none while a cap is below the
  seats held, which the job run says), those already warned first, then the longest idle; a seat that cannot be taken
  does not keep the turn; without a cap, never; a seat never used counts from the day it was given (`reclaimNeverSignedIn`, `true`); warnings start when the
  need appears and are taken back and told when it goes; a warning counts only once delivered and its date is a promise; no removal without a fresh read of Looker; a final warning expires 14 days after its date; a run removes
  at most 10 % of the seats of an environment and of all (at least one), kept as a safety against a wrong reading, the longest idle first, tells the others their
  new date and is recorded as failed (the alert); the group manager is told of the final warning (#113: one summary per manager and run, through the outbox, after
  the e-mails about requests) and of the removal (the
  latter with the `seatRemoved` e-mails); a removal retried looks at the activity again and keeps who used their access, after reading the membership at Google
  (`looker.cancel.scope`: it may have landed; added back if so); another reason takes a waiting one over; an account
  Looker no longer names is given up after eight retries (per seat) and shown to the administrators. A date told stands
  through an exception added and taken off (#108: a removal came five days before a date told earlier, because the
  exception forgot it); only a use of Looker starts over.
  Open: whether exceptions are more
  than a list of accounts (no end date, no group), and `reclaimDays` above 90 (refused: Looker keeps 90 days of
  queries).
- `looker.inactivity.shadow` (#110, proposed 2026-12-28): the job has a shadow mode of its own,
  `inactivity.shadowMode`, `true` by default, because the plugin's shadow mode creates no seat to try it on: `enabled`
  alone removes nobody. It says who would be warned and when, records no warning, and leaving it starts the delays anew.
  Switched off or back in it, the standing warnings are taken back and said (the date forgotten; an exception keeps it),
  through the outbox, each manager getting one summary that counts the seats of their groups, without names. Job runs
  are kept 90 days (`jobRunRetentionDays`), since a shadow run names accounts; the last run of each job stays, without
  what names somebody (#113).
- `looker.cancel.scope` (#39, proposed 2026-12-25): `POST /v1/requests/{id}/cancel` closes approved grants and
  replacements only; an approved revoke answers `409 NOT_CANCELLABLE` and is retried until written, because its removal
  may already have landed. Open: how an administrator ends a removal that can never be written.
- `spec.suite-alignment` (#29) and `tiers.official` (#30) were accepted by the operator on 2026-12-06 and moved to the
  table above.
