### Fixed

- Authorisation comes first when approving and replacing; an unknown system reason is not shown.
- A cancelled grant no longer leaves a member without a seat when a later grant was waiting (#82).
- The adopter playbook says how to find and end a removal that keeps failing (#83).
- `GET /v1/audit` accepts `system:<job>` as the `actor` filter.
