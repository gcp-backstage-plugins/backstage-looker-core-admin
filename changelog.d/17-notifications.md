### Added

- E-mails through gcp-core about access requests: a request waiting for a decision (to who may decide it), approved,
  closed, place obtained in the waiting list, withdrawn, access failed, access in place, seat removed by somebody else;
  a run at `/v1/admin/jobs` says who could not be told (that route now gives the last 20 runs of each job); each event can be switched off
  (`lookerCoreAdmin.notifications.events`) (#17).

### To do when you upgrade

- An additive migration (`looker_notification_outbox`) runs at start; no e-mail is sent about what happened before.
  E-mails leave once `gcpCore.notifications` is configured and shadow mode is off, here and in `gcpCore` (#17).
- To go back, see "E-mails" in the playbook: the table and its migration row have to be removed (#17).
