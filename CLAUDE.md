# CLAUDE.md

Claude Code reads this file; the rules for every coding agent are in `AGENTS.md`. Product details: [README.md](README.md).

@AGENTS.md

<!-- harness:begin harness -->
## Shared harness: Belayline 0.10.1

This block is managed by `scripts/harness-sync.sh`, which lives in the [Belayline](https://github.com/francoisgn/belayline-agentic-harness) harness repository, not in this repository: do not edit it here (propose changes in the harness). To update: skill `/harness-update`, or, from the root of this repository, clone the harness at the wanted tag next to it (`git clone --depth 1 --branch vX.Y.Z https://github.com/francoisgn/belayline-agentic-harness.git ../belayline`) then run `../belayline/scripts/harness-sync.sh --target .` (`.harness/docs/ADOPTION.md` §Updates).

**Precedence**: the project rules win over the harness. The project records each deviation from the harness, with its reason, in the "Harness overrides" section of its `AGENTS.md`; its settings go in `.harness/config.json`; everything outside this block belongs to the project. Order on a conflict: "Harness overrides" section, then the rest of the project rules (`AGENTS.md`, `CLAUDE.md`), then `.harness/config.json`, then `.harness/docs/`. Report an unresolved conflict in an issue of the project.

@.harness/docs/ESSENTIALS.md

Read as the task requires (not loaded by default): method `.harness/docs/METHODOLOGY.md`, conventions `.harness/docs/CONVENTIONS.md`, lessons `.harness/docs/LESSONS.md` (self-review before every PR), reviews `.harness/docs/REVIEW-ROUNDS.md`, orchestration and model choice `.harness/docs/ORCHESTRATION.md`, branches and releases `.harness/docs/BRANCHING-RELEASE.md`, CI budget and security `.harness/docs/CI-BUDGET.md`, project README `.harness/docs/README-STANDARD.md`, Mac handoff `.harness/docs/MAC-HANDOFF.md`.
Skills: `/intent`, `/lot-start`, `/lot-finish`, `/local-check`, `/review-round`, `/feedback-triage`, `/lessons-check`, `/readme-update`, `/status-report`, `/compliance-review`, `/lesson-propose`, `/harness-update`.
<!-- harness:end harness -->

## The project
Apache-2.0 Backstage plugin to govern Looker (Google Cloud core) access and licences: Scaffolder self-service, Google
Groups as the access control plane, seat caps and FIFO waitlist, inactivity reclamation, drift, FinOps. Suite contract:
[SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md). Four packages (ADR 0001, yarn workspace `plugins/*`, scope `@gcp-backstage`):
`plugins/looker-core-admin` (frontend, new frontend system + legacy export), `plugins/looker-core-admin-backend` (New
Backend System, REST `/api/looker-core-admin/v1`, PostgreSQL, Looker API 4.0 client, jobs),
`plugins/looker-core-admin-common` (isomorphic contracts, permissions, pure engines) and
`plugins/scaffolder-backend-module-looker-core-admin` (Scaffolder actions). Public contract for adopters:
`templates/`, `HOW_TO_INTEGRATE.md`, `docs/iam-permissions.md`, `config.d.ts`. Intent: `docs/spec/`. Status:
pre-alpha, built in lots (`docs/LOTS.md`).

## Build and tests
- `bash scripts/local-check.sh` (`--quick` for changed paths): replays `.github/workflows/ci.yml` locally. A missing
  tool gives INCOMPLETE, never green.
- Node `^24.15.0 || ^26.13.0`; from the root: `yarn install --immutable && yarn tsc && yarn lint && yarn test
  --coverage && yarn build && yarn check:generated`. `yarn test` runs every package (check the count, 0 tests is not
  green). Per package: `yarn workspace <name> test|lint|build`.
- Database tests run against a **real PostgreSQL 16**, never SQLite (SUITE.md §3): set
  `BACKSTAGE_TEST_DATABASE_POSTGRES16_CONNECTION_STRING` (read by `TestDatabases` of `@backstage/backend-test-utils`);
  without it those tests are skipped and the run says so. Locally: `bash scripts/test-postgres.sh` starts a throwaway
  cluster (`initdb` + `pg_ctl`, no Docker) and runs the tests against it. CI uses a `postgres:16` service container.
- Linux container is enough; nothing here needs a Mac.

## Project conventions
- Genericity (`docs/DECISIONS.md` › `repo.genericity`): no company-specific value; everything is configuration.
- English everywhere. Zod on every API payload; `config.d.ts` with `@visibility secret` on every credential.
- Engines in `-common` are pure (no I/O, time passed in) and fully unit-tested, test first.
- Every external write goes through the shadow write boundary; shadow mode is the default.
- A change to a template or the playbook updates `HOW_TO_INTEGRATE.md` in the same PR.

## Branches and CI
Model B: a single integration and default branch, `master`, protected (also in `.harness/config.json`). Branches
`<type>/<short-name>` with type in lot, fix, feat, chore, docs. CI: `.github/workflows/ci.yml` (project checks,
nothing on a draft) and `.github/workflows/harness.yml` (labels, hygiene, settings, docs, security).

## Project-specific labels
In `.github/labels.local.json`: `area: frontend`, `area: backend`, `area: common`, `area: scaffolder`,
`area: templates`, `area: docs`, `area: ci` (one per issue at triage, by the code touched) and `fork-change`.
