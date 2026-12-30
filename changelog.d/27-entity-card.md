### Added

- A Looker card and tab on catalog entities annotated `looker-core.io/domain` or `looker-core.io/managed-groups`: seats
  against the caps, cost, members and, for the group manager, replacing a member; legacy exports too (#27, #65).
- `POST /v1/team-seats`: a team's seats, for its group manager, administrators and reporting readers.
- The figures are those of the report (money in cents, activity that was not read is said so), and one wrong address in
  the annotation no longer hides the team.
