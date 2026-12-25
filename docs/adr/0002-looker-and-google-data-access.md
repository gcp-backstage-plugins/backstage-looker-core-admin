# 0002 — Looker and Google data access: groups write, Looker API 4.0 read-only, licence tier derived from permissions

**Status:** Accepted — 2026-12-06 (operator, session of 2026-12-06; `docs/DECISIONS.md` › `tiers.official`,
`looker.api-user`, `looker.activity-query`, `looker.authentication`; issues #30 to #33)

## Context

Spec §3 makes Cloud Identity Google Groups the only access control plane, mirrored into Looker groups, with a
read-only Looker API 4.0 user for inventory and `system__activity` telemetry. Each fact below was read on 2026-12-06
in the official documentation; what could not be confirmed is listed under "Open questions", never assumed.

Facts:

1. **User types (licences).** Looker (Google Cloud core) has three end-user types: **Developer**, **Standard** and
   **Viewer** ([Looker (Google Cloud core) editions](https://docs.cloud.google.com/looker/docs/looker-core-edition-types),
   [Looker pricing](https://cloud.google.com/looker/pricing)). "Conversational Analytics" is not a user type there:
   it appears as a monthly data-token allowance per user type.
2. **Tier from permissions.** "The permissions granted to a user determine how that user is classified under the
   Looker license": Developer if the user has the Admin role or one of `develop`, `manage_models`, `see_datagroups`,
   `see_logs`, `see_pdts`, `sudo`; Standard if none of those but one of `create_prefetches`, `explore`,
   `manage_homepage`, `manage_spaces`, `save_content`, `see_queries`, `see_schedules`, `see_system_activity`,
   `see_users`, `use_sql_runner`, `save_agents`, `admin_agents`; Viewer if `access_data` and none of the above
   ([Roles, section "Permissions and Looker licenses"](https://docs.cloud.google.com/looker/docs/admin-panel-users-roles)).
   Granting `chat_with_explore` to a Viewer does not raise the tier (same page).
3. **Access through IAM.** Sign-in needs the permission `looker.instances.login`, held by the predefined roles
   `roles/looker.instanceUser`, `roles/looker.viewer` and `roles/looker.admin` (not by `roles/looker.schemaViewer`);
   principals can be users, groups or domains ([Access control](https://docs.cloud.google.com/looker/docs/looker-core-access-control)). Users are created
   at first sign-in; access is removed through IAM, and the account still appears active on the Users page
   ([User management](https://docs.cloud.google.com/looker/docs/looker-core-user-management)).
4. **Group mirroring.** With Google OAuth, Looker can mirror Google Groups into Looker groups and assign Looker roles
   to each mirrored group; membership is read at each user's next sign-in, only **direct** memberships count, and
   admins cannot change mirrored memberships in Looker. Prerequisites: Cloud Identity API enabled, scope
   `cloud-identity.groups.readonly` on the OAuth client, "Who can view members" set to group members
   ([Use Google OAuth for user authentication](https://docs.cloud.google.com/looker/docs/looker-core-manage-users)).
5. **API login.** `POST /api/4.0/login` with `client_id` and `client_secret` as form body parameters returns
   `access_token`, `token_type`, `expires_in`; calls send `Authorization: token <access_token>`
   ([ApiAuth login](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/ApiAuth/login),
   [API authentication](https://docs.cloud.google.com/looker/docs/api-auth)). API credentials belong to a Looker
   user, and service accounts are the only accounts that can be created in the instance (user management page).
6. **Inventory.** `GET /api/4.0/users` (paged with `limit` and `offset`) returns `email`, `is_disabled`, `group_ids`,
   `role_ids`, `is_service_account` and per-credential `logged_in_at`
   ([all_users](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/User/all_users)).
7. **Activity.** `POST /api/4.0/queries/run/{result_format}` runs an inline query (`model`, `view`, `fields`,
   `filters`, `limit`)
   ([run_inline_query](https://docs.cloud.google.com/looker/docs/reference/looker-api/latest/methods/Query/run_inline_query));
   `see_system_activity` lets a user access the System Activity Explores (roles page).

## Decision

- **Writes** happen only on Cloud Identity group memberships (through the `gcp-core` groups client and its shadow
  write boundary). The plugin never writes to Looker and never creates IAM bindings. Removing a user from the managed
  group removes the access; the Looker role change follows at the user's next sign-in (fact 4), which the sync job
  reports as "pending sign-in" instead of drift.
- **Effective tier** of a Looker user is computed by a pure engine from the union of the permissions of the user's
  roles (direct and through groups), with the classification of fact 2. The managed group's `roleTier` is the
  *expected* tier; a difference is a drift finding (`tier_mismatch`).
- **Tier ids** default to `developer`, `standard`, `viewer` (fact 1). The configuration accepts other tier ids, so an
  adopter can keep a `conversational_analytics` group; such a tier is a governance label mapped to a licence tier
  (`licenceTier`, default its own id when it is one of the three) for cost and caps (ADR 0003).
- **Looker API 4.0** is called with a read-only API user; the token is cached in memory until `expires_in` minus a
  margin, refreshed on 401 once, never logged. Inventory uses `limit`/`offset` paging.
- **Telemetry** comes from `system__activity` through `POST /queries/run/json`; the view and field names are a
  constant (`DEFAULT_ACTIVITY_QUERY`, the simulator's names) overridable by `providers.lookerApi.activityQuery`,
  required with a live Looker API (decision `looker.activity-query`).
- Every client has a deterministic simulator selected by `providers.*.mode: simulated` (SUITE.md §5).

## Open questions, decided by the operator on 2026-12-06 (#31, #32, #33)

1. The minimal Looker permission set of the API user: `see_users` and `see_system_activity` are documented; whether
   listing groups (`GET /groups`) and roles with their permission sets (`GET /roles`) needs more (for example
   `manage_groups` / `manage_roles`) is not documented. Note: by fact 2 the API user itself is a **Standard** user.
2. The exact `system__activity` Explore and field names for last sign-in, last query and query counts on Looker
   (Google Cloud core).
3. Whether group mirroring applies when the instance uses Workforce Identity Federation or SAML/OIDC instead of
   Google OAuth (the mirroring page covers Google OAuth only).

Decisions: (1) a read-only API user, plus the configuration fallback `roleTierFallback` (role name -> licence tier)
when it cannot read permission sets; (2) the field list is a constant overridable by configuration; (3) Google OAuth
only in v1 (`environments[].authentication: google-oauth`, anything else refused at start), nested groups out of
scope.

## Consequences

- No Looker admin credential is ever needed; the blast radius of the plugin is the managed groups.
- Drift must tolerate the sign-in delay of fact 4.
- The live Looker client is written and tested, but nothing calls it yet (the jobs of LOT-003 will). Its activity
  query comes from configuration, and a live API needs the instance's System Activity names in
  `providers.lookerApi.activityQuery`.
