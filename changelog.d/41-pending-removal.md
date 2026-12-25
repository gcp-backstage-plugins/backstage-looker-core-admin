### Fixed

- A removal that takes an add back no longer removes somebody who got access since: while it is pending, a new grant
  for that account answers `409 REMOVAL_PENDING`, and it is closed as `SUPERSEDED` if the account holds a seat (#41).
