### Added

- The drift engine reports a group member without a seat as `unseated_group_member`, whatever their sign-in history
  (the sync that feeds it is not built yet). The `looker.request.fail` audit row says whether a seat was released
  (`details.seatReleased`) (#47).
