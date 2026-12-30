# IAM and Looker permissions

Every permission the plugin needs, why, and on which resource (SUITE.md §6, public contract). Least privilege: the
plugin never needs a Looker admin, a Google Workspace super admin or a domain-wide delegation. Facts and sources:
[ADR 0002](adr/0002-looker-and-google-data-access.md). Terraform: [`templates/terraform/`](../templates/terraform/).

## Identities

| Identity | What it is | Credentials |
|---|---|---|
| Backend service account | The runtime identity of the Backstage backend (`<service-account>@<gcp-project-id>.iam.gserviceaccount.com`) | ADC or Workload Identity Federation; no key file |
| Looker API user | A read-only service account **inside** the Looker instance, with API credentials | `clientId` / `clientSecret` from environment variables, `@visibility secret` |
| Managed Google Groups | One group per domain, environment and tier; members get the Looker access | none (they are principals) |
| Deployer | The CI identity that applies `templates/terraform/` | WIF bound to the workflow or push pipeline that applies, on one protected branch |

## Google Cloud

| Permission or role | Granted to | On | Why | Mode |
|---|---|---|---|---|
| `roles/looker.instanceUser` | each managed group | the Looker project | members can sign in ([access control](https://docs.cloud.google.com/looker/docs/looker-core-access-control)) | set once by Terraform |
| `resourcemanager.projects.getIamPolicy` (custom role) | backend service account | the Looker project | detect direct user bindings (drift) | read |
| Cloud Identity group role `MANAGER` | backend service account | each managed group only | before an add, look one account up (`groups.lookup`, `groups.memberships.lookup`, then `get` or `list`), or list the members; add and remove members (grant, replace, reclaim), through the `gcp-core` groups client | write, behind shadow mode |

The exact Cloud Identity Groups API rights of a service account that is a group manager are owned by `gcp-core`
(its `docs/iam-permissions.md`); this plugin needs nothing beyond what that client documents. The reads before an add
accept the OAuth scope `cloud-identity.groups.readonly` or `cloud-platform`
([memberships.lookup](https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/lookup)). Without
the right, nothing is taken back. To verify on a real group: that the role `MANAGER` is enough for these reads.

## Looker (inside the instance)

The API user is a Looker service account (the only accounts that can be created in a Looker (Google Cloud core)
instance, [user management](https://docs.cloud.google.com/looker/docs/looker-core-user-management)) with one custom
role:

| Permission | Why | Source |
|---|---|---|
| `see_users` | list users with their roles and groups (`GET /api/4.0/users`) | [roles](https://docs.cloud.google.com/looker/docs/admin-panel-users-roles) |
| `see_system_activity` | last sign-in and query activity from the System Activity Explores | same |
| `access_data` on the `system__activity` model set | run the activity query (`POST /api/4.0/queries/run/json`) | same |

Not documented: whether `GET /groups` and `GET /roles` with permission sets need more than `see_users`, and the
System Activity field names on Looker (Google Cloud core). The API user stays read-only (decisions of 2026-12-06):
if it cannot read permission sets, set `lookerCoreAdmin.roleTierFallback` (role name -> licence tier); with a live
API, set the System Activity view and fields of your instance in `providers.lookerApi.activityQuery`. Note: with
`see_users` and `see_system_activity` the API user itself is classified as a **Standard** user (same page, section
"Permissions and Looker licenses"): count one Standard licence for it.

## Backstage permissions

Declared by the plugin (`lookerCoreAdminPermissions`) and checked by the REST API `/api/looker-core-admin/v1` through
the permission framework ([permissions](https://backstage.io/docs/permissions/overview)); grant them in your
permission policy. Every route but `GET /v1/health` also needs a signed-in user (401 otherwise); a missing permission
answers 403 with the suite error envelope.

| Permission | Routes | Notes |
|---|---|---|
| none (signed-in user) | `GET /v1/me`, `GET /v1/groups`, `GET /v1/context` | |
| group manager, `looker.admin.read`, `looker.admin.manage` or `looker.reporting.read` | `POST /v1/team-seats` | a team's seats; member addresses not for `looker.reporting.read` alone |
| `looker.request.create` | `POST /v1/requests` | grant or self-revoke; revoking someone else needs the group manager or `looker.admin.manage` |
| `looker.request.read` | `GET /v1/requests` | `scope=mine` (default) or `managed` (groups you manage; every group for a default approver); `env` keeps one environment |
| `looker.admin.manage` | `POST /v1/requests/{id}/cancel` | closes an approved grant or replacement, with a reason (audited) |
| `looker.request.create` | `POST /v1/requests/preview`, `POST /v1/requests/{id}/withdraw` | the answer of the rules for oneself; withdraw one's own waiting request |
| `looker.request.approve` | `GET /v1/approvals` | only what the caller may decide |
| `looker.request.approve` | `POST /v1/requests/{id}/approve`, `/reject` | the caller must also be an approver of that request (or hold `looker.admin.manage`), never its requester or target |
| `looker.user.replace` | `POST /v1/replacements` | the caller must also be the group manager or hold `looker.admin.manage` |
| `looker.reporting.read` | `GET /v1/reporting/summary`, `GET /v1/reporting/export.csv` | |
| `looker.admin.read` | `POST /v1/audit/search` | the audit search, addresses in the body |
| `looker.admin.read` | `GET /v1/drift`, `GET /v1/audit`, `GET /v1/requests?scope=all` | |
| `looker.admin.read` | `GET /v1/admin/jobs`, `GET /v1/admin/jobs/{id}` | what each job run read and did. Runs name accounts: the inactivity in its shadow mode (`would`, `idle`, up to 200 each) seats it cannot take (`notTakeable`), and the daily list of removals to check (`looker-removals`, `removals`): runs are deleted after `jobRunRetentionDays` (90) |
| `looker.admin.manage` | `POST /v1/admin/sync`, `POST /v1/admin/activity` | also lifts the approver and manager checks above |
| `looker.admin.manage` | `GET`, `POST /v1/admin/adoption`, `POST /v1/admin/adoption/prepare`, `/undo` | takes over the members who have no seat; the list names them; writes nothing at Google |

**Warning**: with the permission framework disabled (`permission.enabled: false`) or an allow-all policy, every
signed-in user holds `looker.admin.manage`, which lifts the approver and manager checks: enable the framework and
grant `looker.admin.manage` and `looker.admin.read` to the plugin administrators only.

## Group mirroring prerequisites (Google OAuth instances)

Mirroring Google Groups into Looker groups needs, on the instance's OAuth client: the Cloud Identity API enabled,
the scope `https://www.googleapis.com/auth/cloud-identity.groups.readonly`, "Who can view members" set to group
members on each managed group, and the Mirror Google Groups toggle on
([Use Google OAuth](https://docs.cloud.google.com/looker/docs/looker-core-manage-users)). Only direct memberships
count, and they are read at each user's next sign-in.
