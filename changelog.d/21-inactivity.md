### Added

- `looker-activity`: inactive seats are warned twice, with the first day a removal can happen, then removed and offered
  to the waiting list, by each tier's `inactivityPolicy`. Off by default (`lookerCoreAdmin.inactivity.enabled`);
  exceptions, a ceiling per run, and `POST /v1/admin/activity` to run it on demand (#21).

### To do when you upgrade

- Nothing while it is off. Before switching it on: a working `gcpCore.notifications`, the live Looker read, and a few
  shadow runs (#21).
