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

#### Members who are already in a group

You can start with groups that have members. The plugin holds no seat for them and removes none of them on its own:

- Right before it adds an account, it asks whether the account is a direct member (gcp-core `lookupMember`). It only
  takes a membership back (after an add that failed, was cancelled or rejected) when the answer was that the account is
  absent. When the account was there, or it could not be told, it stays, and the audit log says so
  (`looker.request.keep_member`, `details.membershipBefore` `member` or `unknown`).
- It lists the group instead in two cases: your own Cloud Identity client has no `lookupMember`, or the look-up cannot
  confirm an absence, which is what every non-member of a group over 1,000 members reads.
- Give the service account the right to look up and list the members of each managed group
  ([IAM](docs/iam-permissions.md)). Check on a real test group what Google answers for an account that is not a member
  and for an alias: neither is documented.
- A request made before this behaviour has no such record: nothing is taken back for it.
- A member without a seat is counted by no cap. The drift engine reports it as `unseated_group_member`; the sync that
  raises the finding once it has read every managed group (below).
- An administrator can give such members a seat ("A Looker already in use").
- A request for such a member gives them a seat. From then on a revoke or a replacement removes them like anybody else.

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
- An approved grant the directory answers for but never confirms is rejected as `TARGET_UNCONFIRMED` after
  `governance.approvedGrantMaxAge` days (default 7, `0` = never), and the head of the queue takes the seat. An
  administrator can close an approved grant or replacement with `POST /api/looker-core-admin/v1/requests/{id}/cancel` and a
  `reason`. A group dropped from the configuration still gets its pending removals.

### The scheduled sync

`looker-sync` runs on `schedule.syncCron` (first run five minutes after a start), one instance at a time. It retries the
approved requests, serves the waiting lists, then reads:

- the members of each managed group (Cloud Identity);
- the Looker users, their roles and System Activity, with `providers.lookerApi.mode: live`: set
  `providers.lookerApi.activityQuery` to the names of your instance. Google documents the `system__activity` model, the
  History explore with "Query Run Count" and "Created Date"
  ([System Activity explores](https://docs.cloud.google.com/looker/docs/usage-reports-with-system-activity-explores));
  the fields of an account's e-mail, last login and last query are not documented. `queries30d` is asked apart, filtered
  on `queryDate` (default `history.created_date`) being in the last `30 days`. With the simulated Looker API beside real
  groups, Looker is not read;
- the directory status of each seat holder, ten at a time.

The environments share the run's time (25 minutes): one that is slow does not take the next one's, and the one reached
longest ago goes first.

**How fresh the figures are.** System Activity Explores are cached for up to 12 hours unless you have Elite System
Activity ([Elite System Activity](https://docs.cloud.google.com/looker/docs/elite-system-activity)), so activity can be
that old when read. Looker keeps 90 days of query history: a last query already known is kept when it leaves the
history, and a seat older than that with none known reads "older than the history". A seat whose activity was not read
for more than `sync.maxReadAgeDays` (default 2) reads "old, last read on …": its idle days and query count are not
given, and it is not counted as idle. An answer that names nobody is a failed read.

It writes nothing to Looker. What it could not read is "not read": a seat's activity stays unknown (never "idle 0
days"), and no finding is resolved on the strength of a source not read. Direct IAM bindings are not read yet.

Departed users are reported (`departed_user`) and their seats removed through the shadow boundary
(`sync.offboardDeparted`, **default `true`**; `false` only reports them).

- **Two readings in a row.** A seat is removed when two runs in a row read its account as inactive: the first only
  reports it. A reading the directory cannot confirm in between starts again, and a second reading less than an hour after
  the first does not count.
- **A ceiling per day.** The departures of the last 24 hours and of the run together may not pass
  `sync.maxRemovalShare` of the seats of one environment, or of all seats; three a day always pass, so that a small
  team loses its two departures. Over it, nothing is removed, an error is logged and the run is recorded as failed
  (`removal_ceiling`).
- **Not on a doubtful directory.** When it cannot confirm more than a fifth of the holders (and more than one), nobody
  is removed and the run is recorded as failed (`directory_in_error`).
- **Looked at again before every write**, the first as the retries: the setting, the environment's shadow mode, the
  directory and the two readings. What no longer holds is closed, never written (`DEPARTURE_NOT_CONFIRMED`); while the
  directory does not answer, it waits. In shadow mode nothing is filed: the run says `wouldRemove`.
- **A write that failed may have gone through.** Before a waiting removal is closed, the membership is read at Google.
  An account found out of the group **stays out if the directory says it has left**: the removal is recorded (the seat
  ends, audited). If it is active and the plugin had sent a removal, it is put back; if the plugin never sent one,
  somebody else took it out: it is not put back, the removal is recorded and said. The plugin knows it asked from
  the row `looker.membership.remove_sending`, written before the call. While the directory, the group or
  shadow mode leaves a doubt, the removal stays open.
- **One list a day to check.** `GET /v1/admin/jobs` shows a failed run `looker-removals` (`removals_to_check`) with the
  `count` and, in `removals`, the account, the group and why: `held` (stays open: check the account in its group) or
  `removed_by_other` (recorded).
- A run cut by its time removes nothing either. An account the directory cannot confirm is never removed; gcp-core's `catalog` directory never reports anybody as inactive.

The reporting summary gives, beside the seats, the members of the managed groups who have none and what they would cost
at their tier's unit cost.

Read what each run did at `GET /api/looker-core-admin/v1/admin/jobs` (`looker.admin.read`): the last 20 runs of each job.

**To go back** to a version without the sync reads: on a database that holds their migration it starts degraded (health
answers `503` and every write route refuses). Stop
every backend instance, run this on the plugin's database, and start the older version. The dates of the last reads and
of the first sightings are lost; upgrading again reads them anew. A database that also holds the e-mails migration needs
the statements of "E-mails" below first.

<!-- go-back-sync-reads -->
```sql
DROP TABLE looker_group_sightings;
ALTER TABLE looker_memberships DROP COLUMN activity_read_at;
DELETE FROM looker_knex_migrations WHERE name = '20261226000000_sync_reads';
```

### E-mails

| Event (`lookerCoreAdmin.notifications.events`) | When | Who gets it |
| --- | --- | --- |
| `requestReceived` | a request waits for a decision | those who may decide it: `governance.defaultApprovers`, and the group manager where the tier allows manager approval; never the requester nor the account asked for |
| `requestApproved` | approved, by a person or by the rules (a replacement too) | the requester and the account asked for |
| `requestRejected` | rejected, cancelled by an administrator, or closed by the plugin | the requester and the account asked for |
| `waitlistPlace` | a request leaves the waiting list | the requester and the account asked for |
| `requestWithdrawn` | its requester withdraws it (from *My access*, or `POST /v1/requests/{id}/withdraw`) | the requester and the account asked for |
| `accessFailed` | Google refuses the change for good | the requester and the account asked for |
| `accessInPlace` | the access is there, for somebody last told "no access yet" | whoever was told so |
| `seatRemoved` | the person is replaced, their seat is removed by somebody else, or for inactivity (whoever writes the removal, a retry included) | the person removed |

Every event is on by default. A removal of one's own seat, the take-back of an access never given and the offboarding of
a departed account send nothing. The warnings of `looker-activity` are its own e-mails, not events of this table. A holder of `looker.request.approve` through your permission
policy who is in neither list above gets no e-mail: the plugin has no address list of them.

The words say what is true when the e-mail leaves: approved is not access while the group is not changed or a seat is
awaited, and an e-mail that leaves late says nothing of an access removed since (or none at all). A request decided
before its "waits for your decision" e-mail leaves sends none. The reason an approver or administrator types when they
reject or cancel a request goes into the e-mail; the requester's justification and the plugin's codes do not.

**Who could not be told.** When a message cannot be delivered (no address to reach, nobody to ask) or keeps failing
(three times in a row, about a quarter of an hour: the mail provider is down), it is logged without an address and
`GET /api/looker-core-admin/v1/admin/jobs` (`looker.admin.read`) shows a failed run `looker-notifications`, one a day
for each reason (`unreached`, `address_failing` when a single address keeps failing, `provider_down`), with the number of messages and, in `requestsWithNoApproverTold`, the
requests that wait and of which no approver was told. **Stop and ask** to fix the addresses or the provider, or decide
those requests.

E-mails go through gcp-core's provider: configure `gcpCore.notifications` (`smtp`, `backstage-notifications`, `log`);
the link is `app.baseUrl` when it is HTTPS. **In shadow mode nothing is sent** (the plugin's `shadowMode`, per
environment, or gcp-core's), and nothing is kept to be sent later. A message is queued with the change it tells, sent
within a minute, tried again for seven days, and deleted after 30 days (kept while its request is open). An instance that stops between the mail server
and the database can send one twice.

**To go back** to a version without the e-mails: on a database that holds their migration it starts degraded. Stop every
backend instance, run this on the plugin's database, and start the older version. What was still to be sent is lost.
A version that old has no inactivity job either: run the statements of "Inactive seats" below too.

<!-- go-back-notification-outbox -->
```sql
DROP TABLE looker_notification_outbox;
ALTER TABLE looker_access_requests DROP COLUMN removal_cause;
DELETE FROM looker_knex_migrations WHERE name = '20261226000001_notification_outbox';
```

### When shadow mode goes off

In shadow mode (the plugin's, gcp-core's or an environment's) nothing is written to Google and no e-mail is queued. What
is recorded meanwhile, and what happens to it once writes are on:

| Recorded in shadow mode | Once shadow mode is off |
|---|---|
| An access asked and approved (`approved`, "Approved, not applied") | **Written** by the next sync: somebody asked for it. Its account is checked again |
| A request in the waiting list | Stays there, served when a seat frees |
| A removal somebody asked for (their own seat, a manager, an administrator) | **Written** by the next sync. It cannot be cancelled: do not ask for a removal you do not want |
| A replacement | **Written** by the next sync: the incoming account is added, then the outgoing one removed |
| A departure | **Nothing is filed**: the job run says `wouldRemove`. The two readings are made meanwhile: **somebody still departed is removed at the first live sync**. One filed in the plugin's or an environment's shadow mode by an earlier version is closed (`DEPARTURE_NOT_CONFIRMED`), never written; one filed under gcp-core's switch alone is like any waiting removal: written if it still stands |
| Inactivity | No warning is recorded and nobody is removed; the delays start once writes are on |
| Seats imported ("A Looker already in use") | Nothing is written for them; from then on they are seats like any other |
| E-mails | None is queued for what happens then. A removal or a replacement asked in shadow mode sends its e-mail when it is written, later |

### A Looker already in use

People who were in the groups before the plugin have no seat: caps, activity and the inactivity leave them out, and
costs only count them apart, as members without a seat.
An administrator (`looker.admin.manage`) takes them over, on the page (*Administration*, *Existing members*) or through
the API. Google is only
read, so **this works in shadow mode**; no e-mail is sent. Routes are under `/api/looker-core-admin/v1`.

1. Wire the groups and their caps in `governance.managedGroups`, and start with `shadowMode: true` and
   `inactivity.enabled: false`.
2. On the page, *Read who has no seat*; by the API, `POST /admin/adoption/prepare`, then `GET /admin/adoption` until
   `state` is no longer `running` (the work goes on in the background, a few minutes for thousands of people). The
   list: `members` to import, `leftOut` with the reason (nested group, service account, outside
   `allowedUserEmailDomains`, inactive or unknown in the directory, open request), `unreadGroups`, `severalGroups` (one
   person in several groups gets **a seat in each**, counted in each), and, per group and tier, `cap`, `held`,
   `toImport` and `over`. Only direct members are read. **Stop** on an unread group or a count that surprises you;
   `over` above 0 removes nobody, and new requests wait. **Those left out keep their access in Google and hold no seat**, departed
   people included: no cap and no inactivity count them (*Seats and cost* shows the user accounts among them as members
   without a seat). Settle them in Google. The list, with its names, is kept for a day; after that, read it again. A run
   cut by a restart is offered again after a minute.
3. Confirm on the page, or `POST /admin/adoption` with the `digest` of that list and in `exclude` the service and shared
   accounts to leave out (an address that matches nobody is given back in `unmatched`). `409` when the list is not the
   one prepared, or another administrator imported since; a change in the groups meanwhile gives the new list
   (`changed`), nothing imported. Each import is in the audit log (`looker.seat.import`). Run again, it adds only who
   has no seat.
4. To go back, *Undo the import* or `POST /admin/adoption/undo` (same `env`, `tier`): the imported seats are forgotten,
   nothing is written at Google. A seat being warned or with an open request is kept and listed. **The people keep
   their access but no longer count**, so the waiting list may be served while they are still in the groups.

An imported seat counts **from the day of the import**: the inactivity warns nobody for a use that stopped before it,
until `warn1Days` have passed. From the import on, these seats are like any other: a departure removes them
(`sync.offboardDeparted`, "The scheduled sync"), and shadow mode still writes nothing.

The plugin keeps this in its database only. It writes no file and opens no merge request.

### Inactive seats

`looker-activity` runs on `schedule.activityCron` only with `lookerCoreAdmin.inactivity.enabled: true`, and warns and
removes only with `inactivity.shadowMode: false` as well ("Switching it on" below); or on demand
(`POST /api/looker-core-admin/v1/admin/activity`, `looker.admin.manage`; `409` while it is off).

**Only for who waits.** The seat of somebody idle is taken back only while a cap holds a request back: the group's
`seatCap` or the tier's `globalSeatCap` is reached **and** a request is in the waiting list. One seat for each request
it lets in, never more; a full group needs a seat of that group, a full tier any seat of the tier; the longest idle
first, after those already warned. **Without a cap, or with nobody waiting, nobody is warned nor removed.** While a cap
is **below** the seats held (it was lowered), one removal would let nobody in, so **none is made**: the job run names
those groups (`overCap`) and a warning is logged; *Seats and cost* shows them, and who waits reads why on their page; the cap is reached again by departures and revokes. The need is looked
at again right before each removal. When it goes away (a seat freed otherwise, the request rejected), the warnings are
taken back at the next run and the person is told; a later need never gives a date sooner than the one told. A waiting
request of an account no longer active does not count.

**A seat that cannot be taken does not keep the turn.** An address no mail reaches, a warned seat not read for more
than 7 days, or a removal filed more than 7 days ago and still not written: the next one is chosen. An account the
directory does not confirm is warned only if nobody else can be. The job run names them (`notTakeable`, with
`not_reached`, `not_read`, `unconfirmed` or `not_named`). A seat in an environment in shadow mode is chosen last.

By each tier's `inactivityPolicy`, counted from the last sign-in or query (or from the day the seat was given), the job
sends, once a seat is needed, a first warning at `warn1Days`, a final one at `warn2Days` (the group manager is told too,
in one e-mail for all the seats a run warns, sent after it), and removes the seat at `reclaimDays`, never sooner than
`reclaimDays - warn2Days` after the final warning. An account already idle past `warn2Days` gets the final warning at
once: **somebody back from a long leave is warned as soon as their seat is needed**, with `reclaimDays - warn2Days`
days to sign in; put them in `inactivity.exceptions` beforehand if that is too short. So a waiting request waits at least `reclaimDays - warn2Days` for such a seat; the e-mail that puts it in the
waiting list says so, and that no date can be given. The freed seat goes to the waiting list. The person removed and the
group manager get one e-mail each, the `seatRemoved` event of "E-mails" (none if it is switched off), also when the
removal is written by a retry.

**A removal Google did not take is tried again**, by the sync. Until it ends, its seat gets no new warning and no new
date. For inactivity, Looker is read again first (once a minute for all, within five minutes a run; unreadable: nothing
is written). Whoever signed in or ran a query meanwhile (or became an exception, or if the job was switched off) keeps
the seat, and so does a removal nobody waits for any more (`NOT_NEEDED`): the membership is read at Google, added back if the removal had landed after all (audited
`looker.membership.add`), and only then is the removal closed (`USED_SINCE`); what cannot be read or added back is tried
again, and an account Google refuses to take back is recorded as removed. An account Looker no longer names is given up
after eight retries (about a day): closed (`ACCOUNT_NOT_NAMED`) and shown as a failed `looker-activity` run,
`removal_not_confirmed`, at `GET /v1/admin/jobs`: check it and remove the seat if needed. **Another reason takes a
waiting inactivity removal over**: a departure, the person's or an administrator's own removal (audited
`looker.request.take_over`, with the justification and ticket given); it is then written whatever the activity, with that
reason's e-mail. A removal asked while the account is being added back takes the add back. A replacement filed before
the removal takes it over too; one asked while the removal waits is refused (`409 DUPLICATE_REQUEST`): ask again once it
is done.

**The date told is kept.** Each warning gives the first day a removal can happen and is stored with it: nothing is
removed before that day, whatever the settings become (a shorter delay applies to new warnings only, a longer one at
once). Making somebody an exception withdraws the warnings, tells them (and, in a summary, the group manager) that the
date no longer holds, and keeps it: taken off again, the new warnings give no sooner one. Using Looker again cancels the warnings, and a new idle period needs new ones. A final warning still not acted
on 14 days after its date expires and is sent again. `GET /v1/me` gives each seat its `warnedAt` and
`removalNotBefore`; warnings are in the audit log.

**It does nothing on a doubt.** No activity read within `sync.maxReadAgeDays`, no warning nor removal. Right before a
removal, Looker is read again: unreadable, or no longer naming somebody with a known use, nothing is removed. Looker
can take up to 12 hours to report a use
([cache](https://docs.cloud.google.com/looker/docs/elite-system-activity)): the mails say to act a day before. A
warning is recorded only once `gcpCore.notifications` answers that it was sent (with `log` alone, nothing is ever
removed). An account the directory does not confirm as active, or that Looker no longer names, is left alone: it was
warned once, each run counts it (`unconfirmed`, `unreadBeforeRemoval`), the audit log names it
(`looker.inactivity.blocked`), and it is warned anew only once it is settled. A run that could not read Looker before a
removal is recorded as failed (`not_read_before_removal`; with the ceiling reached too, both are said).

**Exceptions and ceiling.** `inactivity.exceptions` are accounts never warned nor removed: a value that is not an
address stops the start, one that holds no seat is named by its place in the job run (`unmatchedExceptions`). Seats
never seen are left alone only when `reclaimNeverSignedIn` (default `true`: a seat never used counts from the day it was given) is `false`. A run removes at most `inactivity.maxReclaimShare` of the
seats, per environment and in all (at least one), even when more requests wait: a safety against a wrong reading; the others are told their new date, and the
run is recorded as failed (`removal_ceiling`) so that somebody looks.

In a shadow mode (the plugin's, gcp-core's or the inactivity's own), nothing is sent nor removed: read in the job runs what it would do
(`wouldWarn`, `wouldRemove`; `idle` names who is idle and nobody waits for). `reclaimDays` cannot exceed 90 while the job is on: Looker keeps 90 days of query
history. Read several shadow runs before switching it on, and check that seat holders are matched to Looker accounts
(drift findings).

#### Switching it on, step by step

Two switches: `inactivity.enabled` starts the job, and `inactivity.shadowMode` (**default `true`**) keeps it from warning
or removing anybody. It is apart from the plugin's `shadowMode`, under which nothing is written, so **no seat exists**:
a seat is recorded only once the group write reached Google, and idle days start no earlier than that. The order below
was followed against the started plugin with a simulated Looker, Google and mail
(`plugins/looker-core-admin-backend/src/plugin.rollout.test.ts`), never against real ones. Routes are under
`/api/looker-core-admin`; "the job runs" are `GET /v1/admin/jobs` and `/v1/admin/jobs/{id}` (`looker.admin.read`), "the
export" is `GET /v1/reporting/export.csv` (`looker.reporting.read`). **A step that shows nothing proves nothing**: do not
go on.

People who were already in the groups before the plugin have **no seat** until an administrator takes them over ("A
Looker already in use"): the job never sees them before that.

1. **Writes on, inactivity off.** `shadowMode: false` and `gcpCore.shadowMode: false`, `inactivity.enabled: false`;
   access requests now change Google groups. Let people get seats this way. **Not empty:** the export has one row per
   person granted, and after a sync (`POST /v1/admin/sync`, `looker.admin.manage`) their `activity` is `read`. **Stop**
   on an empty export or `not read`.
2. **Right activity fields.** For about 20 of those rows, some of whom only use dashboards, schedules or the API, compare
   `lastLoginAt` and `lastQueryAt` with Looker's own Users page and what you know of them. Google does not document all
   the field names of `activityQuery`. **Not empty:** dates, on the rows of people you know use Looker. **Stop** if one of
   them reads empty or old: fix the fields, or put the account in `inactivity.exceptions`.
3. **Inactivity on, in its shadow mode:** `inactivity.enabled: true`, `shadowMode` left `true`, with your real delays.
   Run it at least as long as the largest `warn1Days` (after `graceDays`), counted from the grants. Access goes on being
   given and nothing is told. Each run (`POST /v1/admin/activity`, then its job run) says who would be warned now, in
   `would`: account, group, idle days and the earliest removal date (the first 200; `wouldWarn` counts all), and in
   `idle` who is idle past `warn1Days` but nobody waits for (account, group, idle days; the first 200). The runs
   name people: they are deleted after `jobRunRetentionDays` (default 90), except the last run of each job, which
   keeps its counts and codes and loses the names.
   **Not empty:** `seats`, with `notRead` at 0, and at the end names in `would` and `idle` that you can explain one by
   one. Also:
   `seats.unconfirmed` in the sync's summary, and no seat holder under another address in `GET /v1/drift`. **Stop** if a
   name surprises you.
4. **Volunteers.** Give them a group and a tier of their own (for example `pilot`, with `licenceTier: viewer`) with short
   delays (`graceDays: 0`, `warn1Days: 2`, `warn2Days: 3`, `reclaimDays: 5`), remove `inactivityPolicy` from every other
   tier, and set `inactivity.shadowMode: false`. Delays belong to a tier and apply in every environment that has a group
   of it; an environment in `shadowMode` still warns and removes nobody. **Give their group a `seatCap` equal to their
   number, and have colleagues ask for as many seats:** nobody is warned before a request waits. **Not empty:** a warning
   mail for each; one who
   signs in (a day before the date) has it cancelled (`warningsCancelled`, after a sync and a run); one who does not is
   removed on or after the date told, leaves the group, gets the mail, and asking again puts them in the waiting list. A run
   removes at most `maxReclaimShare` of the seats, at least one: with a few volunteers that is **one a run**, and the
   others wait in a run recorded as failed (`removal_ceiling`), which is expected here. **Stop** on a removal that was
   not announced, a mail that does not arrive, or another failure you cannot explain.
5. **Wider.** Put back each tier's real delays, one tier at a time. Keep `maxReclaimShare` at 0.1, set the
   `seatCap` and `globalSeatCap` you pay for, and list the service accounts in `exceptions`. Read the job runs every day for a whole cycle
   (`reclaimDays`): `removed`, `deferred`, `unconfirmed`, `unreadBeforeRemoval`, `notDelivered`; a failed run says why
   (`removal_ceiling`, `not_read_before_removal`, `removal_not_confirmed`). The pages do not show the removal date yet
   (#106): the mails, the export (`removalNotBefore`) and `GET /v1/me` do. **Stop** on a ceiling reached that you did not
   expect.

**Turning it off** (`inactivity.enabled: false`, or `shadowMode` back to `true`, and restart): at the next sync (five
minutes after the start) every standing warning is taken back; the date is gone, and an old warning no longer counts if
it is turned on again. An inactivity removal still waiting is dropped at its next retry. The mails saying so leave through
the outbox, a hundred a minute, after the e-mails about requests: one to each person, and **one summary to each group manager** told of final warnings,
counting the seats of their groups. Each is checked as it leaves (dropped if warned anew meanwhile) and tried again for
seven days like the others. While the plugin's own `shadowMode` is on, nothing is sent or taken back.

**To go back** to a version without this job: remove `lookerCoreAdmin.inactivity` from the configuration (the older
version refuses keys it does not know and does not start). On a database that holds the migration it starts degraded:
stop every backend instance, run this on the plugin's database, and start the older version. The warnings told
are lost; upgrading again warns anew.

<!-- go-back-inactivity -->
```sql
ALTER TABLE looker_memberships DROP COLUMN warning_json;
DELETE FROM looker_knex_migrations WHERE name = '20261226000002_inactivity_promise';
```

## Phase 3. IAM and Looker API access

- Apply `templates/terraform/` with the CI templates (`templates/ci/github/` or `templates/ci/gitlab/`), keyless.
- In each Looker instance, create the read-only API service account and its role
  ([docs/iam-permissions.md](docs/iam-permissions.md)).
- **Stop and ask** before granting anything broader than that document lists.

## Phase 4. Wire the packages

Follow `templates/backend-wiring.ts` and `templates/frontend-wiring.tsx`.

### Install from GitHub

The packages are not on npm yet: your application takes them from this repository, pinned to a commit (SUITE.md §2,
[how gcp-core does it](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/master/docs/adr/0004-distribution-as-git-dependency.md)).
Yarn clones the repository, installs it and builds each package, once per commit.

**Inputs**: an application on **Yarn 4** (what `@backstage/create-app` makes) and **Node `^24.15.0 || ^26.13.0`**;
`git`, and access to `github.com` from the machines that install; `<sha>`, the full commit of this repository you
install: the one of [README › Install](README.md#install), or the one of the pull request you were asked to try.

**Before you install**, in the adopter's application:

- **Backstage release.** `npx @backstage/create-app@0.9.5` (Backstage 1.58) makes an application that builds as it is.
  On Backstage 1.57, new (`create-app@0.9.4`) or existing, add one line to the root `resolutions`:

  ```json
      "@backstage/cli": "0.37.0",
  ```

  Without it, `yarn build:all` or `yarn start` can stop, with or without this plugin, with `TypeError: Cannot read
  properties of undefined (reading 'join')` at `cmd.path.join` in `CliInitializer`: the application resolved
  `@backstage/cli-module-*` releases that the 0.36 CLI cannot load. Remove the line when you move to 1.58.
- **`git`** is needed wherever `yarn install` runs, the image build included: in `packages/backend/Dockerfile` of a new
  application, add `git ca-certificates` to the `apt-get install` line, else the image build stops (`spawn git ENOENT`).
- **First install.** Yarn builds each package from its repository and prints nothing meanwhile: allow several minutes.
- **PostgreSQL** as the database (a new 1.57 application comes with SQLite, which the plugin does not support; a new
  1.58 one with `embedded-postgres`). In `app-config.yaml`, for your own server:

  ```yaml
  backend:
    database:
      client: pg
      connection:
        host: ${POSTGRES_HOST}
        port: ${POSTGRES_PORT}
        user: ${POSTGRES_USER}
        password: ${POSTGRES_PASSWORD}
  ```

1. In the **root** `package.json`, add these lines to `resolutions` (keep yours). The packages refer to each other by
   version numbers that no registry has; without these lines `yarn install` fails on the first missing one. The
   gcp-core commit must be the one of the root `package.json` of this repository at `<sha>`. With several plugins of
   the suite whose commits pin different gcp-core commits, use the newest of those gcp-core commits on every gcp-core
   line:

```json
  "resolutions": {
    "@gcp-backstage/backstage-plugin-gcp-core-common": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-common&commit=dd90eec3991badb85523fe5c75ecb231d6316e5f",
    "@gcp-backstage/backstage-plugin-gcp-core-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-node&commit=dd90eec3991badb85523fe5c75ecb231d6316e5f",
    "@gcp-backstage/backstage-plugin-gcp-core-react": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-react&commit=dd90eec3991badb85523fe5c75ecb231d6316e5f",
    "@gcp-backstage/backstage-plugin-looker-core-admin": "git+https://github.com/gcp-backstage-plugins/backstage-looker-core-admin.git#workspace=@gcp-backstage/backstage-plugin-looker-core-admin&commit=<sha>",
    "@gcp-backstage/backstage-plugin-looker-core-admin-backend": "git+https://github.com/gcp-backstage-plugins/backstage-looker-core-admin.git#workspace=@gcp-backstage/backstage-plugin-looker-core-admin-backend&commit=<sha>",
    "@gcp-backstage/backstage-plugin-looker-core-admin-common": "git+https://github.com/gcp-backstage-plugins/backstage-looker-core-admin.git#workspace=@gcp-backstage/backstage-plugin-looker-core-admin-common&commit=<sha>",
    "@gcp-backstage/backstage-plugin-scaffolder-backend-module-looker-core-admin": "git+https://github.com/gcp-backstage-plugins/backstage-looker-core-admin.git#workspace=@gcp-backstage/backstage-plugin-scaffolder-backend-module-looker-core-admin&commit=<sha>"
  }
```

2. In `packages/backend/package.json`, add to `dependencies`:

```json
    "@gcp-backstage/backstage-plugin-looker-core-admin-backend": "git+https://github.com/gcp-backstage-plugins/backstage-looker-core-admin.git#workspace=@gcp-backstage/backstage-plugin-looker-core-admin-backend&commit=<sha>",
    "@gcp-backstage/backstage-plugin-scaffolder-backend-module-looker-core-admin": "git+https://github.com/gcp-backstage-plugins/backstage-looker-core-admin.git#workspace=@gcp-backstage/backstage-plugin-scaffolder-backend-module-looker-core-admin&commit=<sha>"
```

3. In `packages/app/package.json`, add to `dependencies`:

```json
    "@gcp-backstage/backstage-plugin-looker-core-admin": "git+https://github.com/gcp-backstage-plugins/backstage-looker-core-admin.git#workspace=@gcp-backstage/backstage-plugin-looker-core-admin&commit=<sha>"
```

4. Wire the backend, in `packages/backend/src/index.ts` (a dependency alone loads nothing there):

   ```ts
   backend.add(import('@gcp-backstage/backstage-plugin-looker-core-admin-backend'));
   backend.add(import('@gcp-backstage/backstage-plugin-scaffolder-backend-module-looker-core-admin'));
   ```

   The frontend needs no code when `app.packages` is `all`, else see
   [`templates/frontend-wiring.tsx`](templates/frontend-wiring.tsx). Its screens use `@backstage/ui`: check that your
   app imports `@backstage/ui/css/styles.css` once. The page is served at `/looker-core`. A catalog entity annotated
   for a team (Phase 1.4) gets a Looker card and tab: nothing to wire in the new frontend system, see the template for
   the legacy one. Member addresses are shown only to the group manager and administrators.
5. From the root: `yarn install`, then `yarn tsc`, `yarn build:all` and `yarn start`. Commit the `package.json` files
   and `yarn.lock`; a CI that runs `yarn install --immutable` then installs the same commit.

**To move to a newer commit**: replace `<sha>` in every line above, copy the gcp-core lines of this repository's root
`package.json` at the new commit, run `yarn install`; database migrations run when the backend starts. Read
_To do when you upgrade_ in [CHANGELOG.md](CHANGELOG.md) for every date you pass.

| What you see | What to do |
| --- | --- |
| `yarn install`: a `@gcp-backstage/…` package is not found on the registry (`404`) | A line of step 1 is missing: add the one for the package the message names |
| `yarn install`: `Packing … failed`, and in the log file Yarn names, `Node … does not satisfy …` | Install and build with a Node of the range above |
| `yarn install`: `Packing … failed`, and in that log, `prepack-git: the build of … failed` | The errors are above that line; check the commit you pinned passed CI |

**To try it without cloud access**: configure PostgreSQL (above) and leave the `lookerCoreAdmin`
section out: the backend warns that the plugin is not configured and `GET /api/looker-core-admin/v1/health` answers
`200`. Do not paste `templates/app-config.example.yaml` with its `<…>` placeholders still in it: an invalid section
stops the whole backend. The page at `/looker-core` then says it could not be loaded (`HTTP_404`). There is no Scaffolder action
yet (it arrives with a later lot, `docs/LOTS.md`).

**Outputs**: `yarn.lock` pins the commit. **Stop and ask the operator if**: the build machines cannot reach
`github.com`, or company policy forbids dependencies built at install time.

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
- In shadow mode no seat exists, so there is no seat count nor idle figure to compare: check the drift findings
  (`GET /v1/drift`) and the unseated members against Looker's Users page, then set `shadowMode: false` (and
  `gcpCore.shadowMode: false`, Phase 2). Seats and their activity appear from then on ("Switching it on").

### A removal that keeps failing

A removal (a `revoke` request) that Cloud Identity does not accept stays `approved` and is tried again at each sync run
(every `schedule.syncCron`, or `POST /api/looker-core-admin/v1/admin/sync`). It cannot be cancelled. To see them:

- `GET /api/looker-core-admin/v1/requests?scope=all&status=approved` (`looker.request.read` and `looker.admin.read`):
  the items whose `requestType` is `revoke`;
- `looker.membership.remove_sending` is written just before each removal is sent to Google (never in shadow mode): it
  is not a second removal, the row `looker.membership.remove` that follows says what became of it. Alone, the process
  stopped in the middle of the call.
- `GET /api/looker-core-admin/v1/audit?action=looker.membership.remove` (`looker.admin.read`): each attempt, with
  `details.outcome` `failed` or `shadow_skip` and `details.requestId`.

To end one, remove the member from the Google group by hand, then run the sync: gcp-core's client looks the membership
up first and counts an absent one as removed. That needs the service account to be able to look it up: if the failure
is a missing right, restore the right. A removal marked `shadow_skip` is not sent at all: it waits for shadow mode to be
off for its environment, and an environment taken out of the configuration counts as shadow mode, so put its entry back.

Until it is written, an ordinary removal keeps the seat counted. The take-back of an add holds no seat: the account
gets no new grant on that group meanwhile (`409 REMOVAL_PENDING`). Other accounts are not affected.

## Phase 7. Report upstream

**Upstream first** (SUITE.md §7): every problem, missing hook or hard-coded value met while integrating is reported
in this repository (Fork change, bug or feature form) **before** any local patch. A local patch without an upstream
issue is a defect of the integration. Keep the report public-safe (no company name, project id, group address or
URL).
