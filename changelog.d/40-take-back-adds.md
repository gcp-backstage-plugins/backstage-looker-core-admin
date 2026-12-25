### Fixed

- A request closed after its Cloud Identity add was tried (rejected or cancelled) now takes the membership back: a
  `revoke` request removes the account, retried until written (#40).

### To do when you upgrade

- An additive migration (`looker_access_requests.add_attempted_at`, `undoes`) runs at start. An add tried before the
  upgrade was not recorded: check the members of your groups against the seats once (#40).
