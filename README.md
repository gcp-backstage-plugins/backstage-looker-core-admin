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
> Pre-alpha, scaffold only. See [Progress](#progress).

**TL;DR**: Looker (Google Cloud core) seats are expensive and handed out through tickets; nobody knows who holds
which tier, idle seats stay paid for, and direct grants bypass governance. This plugin turns access into a
Backstage self-service: request, approve, swap a seat, see your team's seats and their cost, and let scheduled jobs
reclaim idle seats and flag drift, all through managed Google Groups and a **read-only** Looker API user. Writes
start in **shadow mode**. Status: **pre-alpha, scaffold only** (see [Progress](#progress)). Part of the
[GCP plugin suite for Backstage](https://github.com/gcp-backstage-plugins).

## What it changes, concretely

| Without it | With it |
|---|---|
| Every access request, upgrade or replacement is a ticket chain between requester, approver, cloud and Looker admins | **Scaffolder templates**: request access, replace a user, onboard a team; approvals in one queue |
| Seat tiers (Developer, Standard, Viewer) cost differently, with no per-team view | **FinOps dashboard**: seats per tier, domain and cost centre, estimated cost, CSV export |
| Direct user grants and manual Looker roles bypass governance | **Google Groups only** (mirrored into Looker groups) and **drift findings** for anything else |
| Departed or idle users keep paid seats | **Notice before reclaim**: reminders at configurable idle days, then removal (shadow mode first) |
| A full tier means "rejected, try later" | **Seat caps with a FIFO waitlist**: visible queue position, automatic promotion when a seat frees |
| Integrating a plugin is a week of reading | **Agent-ready**: [HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md), templates, least-privilege IAM |

## How it works

![Planned architecture (nothing shipped yet): users reach the frontend plugin and the Scaffolder module, both calling the backend REST API v1, which stores state in PostgreSQL 16 and runs scheduled sync and activity jobs; pure engines in the common package decide policy, queue, inactivity, drift and cost; the gcp-core service writes Cloud Identity group memberships in shadow mode first; a read-only Looker API user reads users, groups, roles and system activity; managed groups hold roles/looker.instanceUser and are mirrored into Looker at sign-in](docs/diagrams/architecture.svg)

<!-- Source: docs/diagrams/architecture.json → `python3 .harness/scripts/diagrams-render.py` → .excalidraw (scene,
     editable on excalidraw.com) and .svg. Commit the three files together. Banner and social preview:
     docs/assets/*.html rendered to PNG with Playwright (1280×320 and 1280×640). -->

## Progress

<!-- Kept up to date by `/readme-update` at the end of each lot: one line per lot, state re-read from the issues. -->
<!-- harness:begin progress -->
| Lot | Scope | State | Issue / PR |
|---|---|---|---|
| LOT-001 | M1 Contracts and pure engines | ⚪ to do | #1 (#5–#13) |
| LOT-002 | M2 Backend core and simulators | ⚪ to do | #2 (#14–#19) |
| LOT-003 | M3 Lifecycle jobs and Scaffolder | ⚪ to do | #3 (#20–#23) |
| LOT-004 | M4 Frontend, catalog and release kit | ⚪ to do | #4 (#24–#28) |
<!-- harness:end progress -->

States: ⚪ to do · 🔵 in progress · 🟠 in review · 🔴 blocked · 🟢 shipped.

## Quick start

**Not yet released**, nothing is published to npm. To try it in a Backstage app, install it from GitHub:
[HOW_TO_INTEGRATE.md › Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github).
To work on the plugin itself (Node `^24.15.0 || ^26.13.0`; Yarn is the
release committed in `.yarn/releases`, so Corepack is not required):

```bash
git clone git@github.com:gcp-backstage-plugins/backstage-looker-core-admin.git
# or, over HTTPS: git clone https://github.com/gcp-backstage-plugins/backstage-looker-core-admin.git
cd backstage-looker-core-admin
yarn install --immutable && yarn tsc && yarn lint && yarn test && yarn build
bash scripts/local-check.sh        # the repository checks, the same as CI
```

No `yarn` command? Run the committed release through Node: `node .yarn/releases/yarn-4.13.0.cjs install --immutable`.

## Configuration

One root, `lookerCoreAdmin`, typed by [`config.d.ts`](plugins/looker-core-admin-backend/config.d.ts) and annotated
in [`templates/app-config.example.yaml`](templates/app-config.example.yaml): environments (one Looker instance
each), licence tiers with unit cost, caps and inactivity policy, managed groups, schedules, and providers
(`simulated` for a zero-cloud demo). `shadowMode: true` is the default. Permissions: [docs/iam-permissions.md](docs/iam-permissions.md).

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
