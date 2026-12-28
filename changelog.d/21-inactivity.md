### Added

- `looker-activity`: inactive seats are warned twice, with the first day a removal can happen, then removed and offered
  to the waiting list, by each tier's `inactivityPolicy`. Off by default (`lookerCoreAdmin.inactivity.enabled`);
  the date told is kept, Looker is read again before a removal, a run removes at most a share of the seats;
  exceptions, and `POST /v1/admin/activity` to run it on demand (#21).

### To do when you upgrade

- An additive migration runs at start; see "To go back" in the playbook before returning to an older version.
- Nothing else while it is off. Before switching it on: a working `gcpCore.notifications`, the live Looker read, and a few
  shadow runs (#21).
