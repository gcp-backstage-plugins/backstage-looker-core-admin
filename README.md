<p align="center">
  <img src="docs/assets/banner.png" width="100%" alt="Looker Core admin, open-source plug-in for Backstage: self-service access, seat tiers and FinOps for Looker (Google Cloud core)">
</p>

<h1 align="center">backstage-looker-core-admin</h1>

<p align="center">
  <strong>A Backstage plugin to govern Looker (Google Cloud core) access and licences.</strong><br>
  <sub>Scaffolder self-service · Google Groups access · seat caps and waitlist · idle-seat reclaim · drift and FinOps</sub>
</p>

<p align="center"><sub>license <a href="LICENSE">Apache-2.0</a></sub></p>

<p align="center">
  <a href="https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/actions/workflows/ci.yml/badge.svg"></a>
  <a href="backstage.json"><img alt="Backstage" src="https://img.shields.io/badge/Backstage-1.57.4-9BF0E1?logo=backstage&amp;logoColor=black"></a>
  <a href="tsconfig.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-plugin_code-3178C6?logo=typescript&amp;logoColor=white"></a>
  <a href="docs/iam-permissions.md"><img alt="Looker (Google Cloud core)" src="https://img.shields.io/badge/Looker-Google_Cloud_core-4285F4?logo=looker&amp;logoColor=white"></a>
  <a href="docs/LOTS.md"><img alt="Status" src="https://img.shields.io/badge/status-pre--alpha-orange"></a>
  <a href="AGENTS.md"><img alt="AGENTS.md" src="https://img.shields.io/badge/AGENTS.md-any_agent-111111"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="CONTRIBUTING.md"><img alt="Contributions welcome" src="https://img.shields.io/badge/contributions-welcome-brightgreen"></a>
  <a href="https://buymeacoffee.com/francoisgn"><img alt="Buy Me a Coffee" src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-francoisgn-FFDD00?logo=buymeacoffee&amp;logoColor=black"></a>
</p>

> [!IMPORTANT]
> Pre-alpha: the backend REST API works, a scheduled job reads the groups, Looker and the directory, access requests
> are told by e-mail through gcp-core ([playbook](HOW_TO_INTEGRATE.md#e-mails)), inactive seats can be warned and
> reclaimed for who waits (off by default), and there is a page at `/looker-core` (my access, approvals,
> administration, with the dashboard and the takeover of the people who already have access) with a card and a tab on
> catalog entities. **Not built yet**: no Scaffolder action. See [Progress](#progress).

**TL;DR**: Looker (Google Cloud core) seats are expensive and handed out through tickets; nobody knows who holds
which tier, idle seats stay paid for, and direct grants bypass governance. This plugin turns access into a
Backstage self-service: request, approve, swap a seat, see your team's seats and their cost, take back idle seats
for who waits and flag drift, all through managed Google Groups and a **read-only** Looker API user. Writes
start in **shadow mode**. Status: **pre-alpha** (see [Progress](#progress)). Part of the
[GCP plugin suite for Backstage](https://github.com/gcp-backstage-plugins).

## Screens

The plugin page is `/looker-core`; a catalog entity annotated for a team gets a Looker card and tab. Screenshots with
sample data.

<img src="docs/images/my-access.png" width="100%" alt="My access: a banner saying that shadow mode is on, my seat with its link to Looker and a button to give it up, a request waiting for an approver with a button to withdraw it, the form to ask for access, closed requests and the environments">

<img src="docs/images/approvals.png" width="100%" alt="Approvals: the requests waiting for your decision, each with who asks and why, the seats taken against the cap, and buttons to approve or reject">

<img src="docs/images/admin.png" width="100%" alt="Administration: seats by tier against their cap with the monthly cost, the members without a seat, then the seats and cost by team, cost centre and environment, with CSV and JSON exports; other parts show the waiting requests, drift and the audit log">

<img src="docs/images/entity-tab.png" width="100%" alt="The Looker tab of a team's catalog page: for each of its groups, the seats against the cap with the monthly cost, the members, and a button to replace one">

## Install

**Needs** Backstage 1.58 (1.57 with one more line), PostgreSQL, Yarn 4 and Node `^24.15.0 || ^26.13.0`. The packages
come from GitHub (nothing is on npm yet), pinned to this commit, the one recommended today:

```text
c2c5829c428a22cd9897a4a33234a96141fa3b48
```

**This commit is older than what this page describes**: it has neither the plugin page nor the scheduled jobs, the
e-mails or the takeover of existing members, which come with the next recommended commit.

It is the `<sha>` of [Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github); the whole playbook is
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md). The plugin starts in **shadow mode**: it changes nothing in Google Groups until you
switch it off.

The suite plugins and gcp-core move together: GCA license manager, Looker core admin and API allowlist at their
recommended commits pin gcp-core `dd90eec`, and an application holds one gcp-core.

## What's new

- **2026-12-25**: before an add, the account is looked up in the group, not compared with a list of addresses; keep the
  rights to look up and to list ([#88](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/88)).
- **2026-12-25**: a member who was in a group before their request stays: read what to do before you upgrade
  ([#86](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/86)).
- **2026-12-25**: an approved request can be cancelled, and no longer waits for ever for an unconfirmed account
  (`approvedGrantMaxAge`, 7 days by default) ([#78](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/78)).
- **2026-12-25**: a request is validated in the same order for everybody: check your API clients ([#80](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/80)).
- **2026-12-25**: call telemetry and an OpenAPI description of the REST API ([#79](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/79)).

All changes and what to do when you upgrade: [CHANGELOG.md](CHANGELOG.md).

## What it changes, concretely

Built, except the Scaffolder actions its templates call. Inactivity reclamation is off, and in a shadow mode of its
own, until you switch it on ([playbook](HOW_TO_INTEGRATE.md#inactive-seats)). Seats that existed before the plugin are
taken over by an administrator ([playbook](HOW_TO_INTEGRATE.md#a-looker-already-in-use)).

| Without it | With it |
|---|---|
| Every access request, upgrade or replacement is a ticket chain between requester, approver, cloud and Looker admins | **The plugin page**: request access, replace a user, approvals in one queue (Scaffolder actions not built yet) |
| Seat tiers (Developer, Standard, Viewer) cost differently, with no per-team view | **FinOps dashboard**: seats per tier, domain and cost centre, estimated cost, CSV export |
| Direct user grants and manual Looker roles bypass governance | **Google Groups only** (mirrored into Looker groups) and **drift findings** for anything else |
| Departed or idle users keep paid seats | Departed accounts lose their seat (after two readings). An idle seat is taken back only while a cap keeps somebody waiting, **after notice** (shadow mode first) |
| A full tier means "rejected, try later" | **Seat caps with a FIFO waitlist**: visible queue position, automatic promotion when a seat frees |
| Integrating a plugin is a week of reading | **Agent-ready**: [HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md), templates, least-privilege IAM |

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/functional-dark.svg">
  <img src="docs/diagrams/functional.svg" width="100%" alt="How a seat request reaches Looker: the REST API, the account and group checks, then the approval policy; an approver when one is needed; seat caps with a waitlist when full; a write boundary that writes nothing in shadow mode and otherwise adds the member to the managed Google Group, which gives access to Looker">
</picture>

The path of a request for a seat (grant). The plugin page sends it to the REST API.

1. **REST API**: `POST /api/looker-core-admin/v1/requests` checks the Backstage sign-in, the permission and the payload.
2. **Account and group checks**: allowed e-mail domain and active managed group; then, for yourself, or when the
   group manager or an admin files it, account active in the directory, not already a member, no open request. A
   failed check refuses the call with an error code and creates no request. A request for somebody else filed by
   anyone else has its account checked when it is approved.
3. **Approval policy**: a pre-approved group whose tier needs no approval goes straight to the seat caps. Otherwise an
   approver decides (a default approver, the group manager when the tier allows it, or an admin), never the requester
   nor the target; a rejection carries a reason. A request nobody could approve is refused.
4. **Seat caps**: with a free seat in the group and its tier, the request is approved; otherwise it joins a first-in,
   first-out waitlist and is promoted when a seat frees.
5. **Write boundary**: the account is checked again, then the write goes through `gcp-core` and its outcome is audited.
   In shadow mode, the default, nothing is written and the request stays approved; `POST /v1/admin/sync` retries it.
6. **Google Group**: with shadow mode off, the user becomes a member of the managed group. The group, not the user,
   holds the IAM role that opens Looker (Google Cloud core), set by the [Terraform template](templates/terraform/main.tf).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.svg">
  <img src="docs/diagrams/architecture.svg" width="100%" alt="What the plugin is made of: four packages in plugins/, loaded by the adopter's Backstage app; the backend uses PostgreSQL and the sibling gcp-core, which reaches Cloud Identity; the Scaffolder module has no action yet; templates/ is copied by adopters and the GitHub workflows check the code">
</picture>

| Part | Role today |
|---|---|
| `looker-core-admin-backend` | `src/service/`: REST API, access service, membership writer. `src/database/`: migrations, store and audit log on PostgreSQL. `src/looker/`: read-only Looker API client and simulator |
| `looker-core-admin-common` | Configuration reader, API contracts, permissions and pure engines, imported by the backend and the frontend |
| `looker-core-admin` | Frontend plugin: the page at `/looker-core` (my access, approvals, administration) and the catalog card and tab, for both frontend systems |
| `scaffolder-backend-module-looker-core-admin` | Scaffolder module: registered, **no action yet** |
| `templates/` | Adopter kit, copied and adapted in the adopter's repositories: configuration, wiring, Terraform IAM, CI jobs, Scaffolder templates |
| `.github/workflows/` | `ci.yml` checks the docs, types, lint, tests and build; `harness.yml` calls the Belayline workflows |
| Backstage app (outside) | Loads the packages; provides sign-in, permissions, the catalog and the Scaffolder |
| gcp-core (sibling repository) | User identity, directory, Google Groups client and shadow writes |
| Cloud Identity (outside) | Holds the managed groups; the client that changes them is **simulated by default** (`providers.cloudIdentity.mode`) |

Diagram sources and how to regenerate them: [docs/diagrams/README.md](docs/diagrams/README.md). Banner and social
preview: `docs/assets/*.html`, rendered to PNG with Playwright.

## Progress

<!-- Kept up to date by `/readme-update` at the end of each lot: one line per lot, state re-read from the issues. -->
<!-- harness:begin progress -->
| Lot | State | Done | Issue / PR |
|---|---|---|---|
| LOT-001 — M1 Contracts and pure engines | 🟢 shipped | 11/11 | [#1](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/issues/1) · [#37](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/37) |
| LOT-002 — M2 Backend core and simulators | 🟢 shipped | 8/8 | [#2](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/issues/2) · [#79](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/79) · [#102](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/102) |
| LOT-003 — M3 Lifecycle jobs and Scaffolder | 🔴 blocked | 2/4 | [#3](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/issues/3) · [#100](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/100) · [#103](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/103) · [#119](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/119) |
| LOT-004 — M4 Frontend, catalog and release kit | 🔴 blocked ⚠ #28: 2 status labels | 5/7 | [#4](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/issues/4) · [#95](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/95) · [#96](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/96) · [#97](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/97) · [#98](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/98) · [#99](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin/pull/99) |
<!-- harness:end progress -->

States: ⚪ to do · 🔵 in progress · 🟠 in review · 🔴 blocked · 🟢 shipped.

## Configuration

One root, `lookerCoreAdmin`, typed by [`config.d.ts`](plugins/looker-core-admin-backend/config.d.ts) and annotated
in [`templates/app-config.example.yaml`](templates/app-config.example.yaml): environments (one Looker instance
each), licence tiers with unit cost, caps and inactivity policy, managed groups, schedules, and providers
(`simulated` for a zero-cloud demo). `shadowMode: true` is the default. Permissions: [docs/iam-permissions.md](docs/iam-permissions.md).
The REST contract is described in
[`openapi.json`](plugins/looker-core-admin-backend/openapi.json), generated from the Zod contracts (`yarn openapi:generate`).

## Source map

What is in the repository today (the plan is [docs/LOTS.md](docs/LOTS.md)).

<!-- readme:begin sitemap -->
```text
README.md           — this page
AGENTS.md           — rules for coding agents, including those integrating the plugin
HOW_TO_INTEGRATE.md — the adopter playbook, for humans and agents: inspect, configure, wire, verify, report upstream
CLAUDE.md           — entry point for Claude Code: imports AGENTS.md and the Belayline essentials
CONTRIBUTING.md     — how to contribute: issue, branch, checks, draft PR, review
CODE_OF_CONDUCT.md  — participation rules
SECURITY.md         — how to report a vulnerability privately
docs/               — spec, ADRs, operator decisions, lot plan, IAM permissions, diagrams
plugins/            — the four packages: looker-core-admin (frontend), -backend, -common (permissions, contracts), scaffolder-backend-module-looker-core-admin
templates/          — adopter kit: app-config example, wiring, Terraform IAM, CI jobs, Scaffolder templates
LICENSE             — Apache-2.0
NOTICE              — attribution notice
backstage.json      — the Backstage release the workspace is pinned to
package.json        — yarn workspace root and its scripts
tsconfig.json       — shared TypeScript configuration
yarn.lock           — pinned dependency tree
scripts/            — local-check.sh (the CI replay), genericity guard, generated-file and import-boundary checks
.github/            — CI and harness workflows, issue and PR templates, labels, repository settings
.harness/           — vendored Belayline harness (do not edit)
.claude/            — agents and skills of the harness for Claude Code
```
<!-- readme:end sitemap -->

## Part of the suite

This plugin belongs to the GCP plugin suite for Backstage; the shared conventions are in the suite contract
(see [AGENTS.md](AGENTS.md)). The sibling repositories, all under the `gcp-backstage-plugins` organization:

| Repository | What it is |
|---|---|
| [backstage-gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core) | gcp-core: shared foundation (auth, clients, directory, notifications, shadow writes, UI kit) |
| [backstage-gca-license-manager](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager) | Gemini Code Assist licence manager |
| [backstage-looker-core-admin](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin) | Looker Core admin (this repository) |
| [backstage-gcp-spend-protection](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection) | Spend protection |
| [backstage-gcp-api-allowlist](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist) | API allowlist |
| [backstage-apigeeX-explorer](https://github.com/gcp-backstage-plugins/backstage-apigeeX-explorer) | Apigee X explorer |

## For coding agents

If you are an agent in **your company's** Backstage repository, read [AGENTS.md](AGENTS.md) and follow
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md); report any missing hook **upstream first**. If you work **in this
repository**, [CONTRIBUTING.md](CONTRIBUTING.md) and the lots of [docs/LOTS.md](docs/LOTS.md) apply, with the
[Belayline](https://github.com/francoisgn/belayline-agentic-harness) method vendored in `.harness/`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): an issue first, upstream first for forks, a branch, `bash
scripts/local-check.sh`, a draft PR and a review by a model or person other than the author. Architecture decisions
are in [docs/adr/README.md](docs/adr/README.md). Security flaws go through [SECURITY.md](SECURITY.md), never a public
issue. Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE); see [NOTICE](NOTICE). The vendored harness in `.harness/` keeps its own MIT licence
([.harness/LICENSE](.harness/LICENSE)).
