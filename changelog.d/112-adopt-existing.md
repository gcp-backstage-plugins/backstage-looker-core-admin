### Added

- An administrator can take over the people already in the managed groups: they are read against the caps in the
  background (`POST /v1/admin/adoption/prepare`, `GET /v1/admin/adoption`), `POST` gives a seat to the list confirmed, `POST /v1/admin/adoption/undo` forgets them. The administration page has it under *Existing members*. Google is only
  read, so it works in shadow mode; no e-mail is sent (#112).

### To do when you upgrade

- Nothing is imported by itself. Imported seats then count against the caps, and the departures and the inactivity apply
  to them as to any seat (idle days from the day of the import). Going back to a version before this one keeps them.
