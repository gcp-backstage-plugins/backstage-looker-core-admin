### Fixed

- A request is validated in the same order for everybody: the address, the group, then, for the person themselves,
  the group manager or an administrator, the account. Every other request is validated when it is approved.
- A system reason about an account is read by that account, the group manager, approvers and administrators; anybody
  else reads `CLOSED_BY_SYSTEM`.

### To do when you upgrade

- A client that files requests for other people without being their group manager or an administrator now gets `201`
  `pending_approval` where it could get `409` or `503`.
- `POST /v1/requests/{id}/approve` may answer `409 TARGET_INACTIVE`, `409 ALREADY_MEMBER`, `409 DUPLICATE_REQUEST` or
  `503 UPSTREAM_UNAVAILABLE`, and the request stays pending.
- A client that reads `reason` must accept `CLOSED_BY_SYSTEM`.
