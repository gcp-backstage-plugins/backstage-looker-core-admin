### Changed

- Before an add, the account is looked up in the group instead of the whole group being listed; the group is still
  listed for your own groups client without `lookupMember`, and when an absence cannot be confirmed (groups over 1,000
  members) (gcp-core#127).

### To do when you upgrade

- Shared foundation `gcp-core` moved to commit `dd90eec`: use it on every gcp-core line.
- Keep the service account able to look up and list the members of each managed group (`docs/iam-permissions.md`).
- `gcpCore.clients.cloudIdentityGroups` you override: `lookupMember` is optional; without it the group is listed, as
  before.
