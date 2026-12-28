### Changed

- **`lookerCoreAdmin.inactivity.enabled: true` alone no longer warns nor removes anybody.** The new
  `inactivity.shadowMode` is `true` by default: the job only says who would be warned and removed (#110).

### Added

- Playbook: the order to switch the inactivity on, what must not be empty at each step, and when to stop (#110).
- Warnings that no longer stand (an exception, the job switched off or back in its shadow mode) are taken back, and the
  person and the group manager are told (#110).

### Fixed

- Two retries at once no longer remove the account that both added back (#110).

### To do when you upgrade

- **If you run the inactivity for real, set `lookerCoreAdmin.inactivity.shadowMode: false` before you upgrade.**
  Without it, the warnings already sent are taken back, people are mailed that their date no longer holds, and nothing
  is removed (#110).
