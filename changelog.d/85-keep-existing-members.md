### Fixed

- A member who was in a managed group before their request is no longer removed when that request is closed after a
  failed add (#85).

### To do when you upgrade

- An additive migration (`looker_access_requests.was_member`) runs at start. Requests made before it have no record:
  nothing is taken back for them, and a removal still pending to undo one is closed as `MEMBER_KEPT`. Compare the
  members of your groups with the seats once (#85).
- The plugin now reads a group's members before it adds one: the service account needs the right to list them. Without
  it, adds still work and nothing is ever taken back (#85).
