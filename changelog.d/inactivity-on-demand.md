### Changed

- **The seat of an inactive person is taken back only while a seat cap is reached and a request waits for it** (one
  seat for each request it lets in, never more; no cap, or a cap below the seats held: never). Warnings start when the need appears, and are taken back and told when it goes
  (#21).
- **The seats of departed users are now removed by default** (`sync.offboardDeparted: true`), after two readings in a
  row, within a ceiling per day (three always pass), and never on a directory that cannot confirm many accounts (#20).
- Seats never used follow the same rule as idle ones, counted from the day they were given
  (`inactivity.reclaimNeverSignedIn: true` by default) (#21).
- The e-mail of a request put in the waiting list says that no date can be given, and the notice an unused seat gets
  before it is taken back.

### Added

- The administration page shows the limits below the seats held, and who waits behind one reads why nothing moves
  (#21).

### Fixed

- A new audit row, `looker.membership.remove_sending`, is written just before each removal is sent to Google (not a
  second removal: the row that follows says its outcome), so that a removal is known as the plugin's even if the process
  stops in the middle of it (#124).
- In shadow mode a departure files nothing any more: the job run says what would be removed (`wouldRemove`). Before
  every write, the setting, the directory and the two readings are looked at again; a removal filed in shadow mode by an
  earlier version is closed at the first run, never written (#20).
- A removal that is no longer to be written, after a write that failed, is closed only once Google is read: the account
  is put back if the write had gone through and the person is still active; who has left stays out. While that cannot be
  done, it stays open. The job runs list once a day what is to check (#20, #124).
- A job stopped midway no longer leaves a manager several summaries; a summary leaves out the environments in shadow
  mode; the purge keeps the last run of each job that really ran (#115).

### To do when you upgrade

- **To keep departures only reported, as before, set `lookerCoreAdmin.sync.offboardDeparted: false` in the same
  deployment as the upgrade** (the former version refuses the key and does not start). Without it, the seats of the accounts your directory says inactive are removed at the second reading, at least an
  hour after the first (up to the ceiling of a day; shadow mode still writes nothing).
- **If you run the inactivity for real:** without `seatCap` or `globalSeatCap`, no seat is taken back any more, and at
  the first run the standing warnings that no request asks for are taken back and said.
- To leave alone the seats never used, set `lookerCoreAdmin.inactivity.reclaimNeverSignedIn: false`.
