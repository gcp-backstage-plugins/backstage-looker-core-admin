### Added

- *My access* on `/looker-core`: one's seats with their links, one's requests with their place in the waiting list,
  asking for access with the answer of the rules before sending, withdrawing a waiting request, giving up a seat (#24).
- `POST /v1/requests/preview` and `POST /v1/requests/{id}/withdraw` (`looker.request.create`). A withdrawn request has the
  new status `withdrawn`.

### To do when you upgrade

- A client that reads request statuses must accept `withdrawn` (#24).
