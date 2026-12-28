### Fixed

- An inactivity removal that is tried again reads Looker first: who used their access meanwhile keeps it, added back at
  Google if the removal had landed; a departure, a removal somebody asks or a replacement takes a waiting one over; no
  new date is told while one waits; an account Looker no longer names is given up and shown in the job runs (#105).
- The group manager is told of a removal a retry writes; the manager's e-mail is now one of the `seatRemoved` e-mails
  (#105).
- Those who wait for the removal ceiling get one new date; a run shows both of its errors (#105).
- A query count that is not a number reads "not read", never 0; large groups are written in smaller batches (#101).
- Playbook: an older version on a newer database starts degraded, it does not fail to start (#101).

### To do when you upgrade

- Nothing: no migration, no new setting (#105, #101).
