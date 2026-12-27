### Added

- A first screen at `/looker-core`, in the new frontend system and as a legacy export: the environments with their
  links, the shadow mode banner, and a plain "no access" state (#65, #27).
- `GET /v1/context`: what the screens need for the signed-in user (environments, tiers, permissions).

### To do when you upgrade

- The screens use `@backstage/ui`: import `@backstage/ui/css/styles.css` once in your app, and copy the
  `backstage-plugin-gcp-core-react` line of the root `resolutions` if you install from GitHub.
