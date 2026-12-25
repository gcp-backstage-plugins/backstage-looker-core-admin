### Fixed

- A request is validated in the same order for everybody: the address, the group, then, for the person themselves,
  the group manager or an administrator, the account. A request for somebody else filed by anybody else now goes to
  the approvers, who get the answer about the account when they decide.

### To do when you upgrade

- A client that files requests for other people without being their group manager or an administrator now gets `201`
  `pending_approval` where it could get `409` or `503`, and `POST /v1/requests/{id}/approve` may answer
  `409 ALREADY_MEMBER`, `409 DUPLICATE_REQUEST` or `503 UPSTREAM_UNAVAILABLE`.
