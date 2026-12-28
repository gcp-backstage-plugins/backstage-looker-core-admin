// Frontend wiring of looker-core-admin. Copy what matches your frontend system.

// The screens use `@backstage/ui`: import its style sheet once in your app (packages/app/src/index.tsx), if it is not
// there already.
import '@backstage/ui/css/styles.css';

// 1. New frontend system (packages/app/src/App.tsx): the plugin is discovered when `app.packages` is `all`, else add it.
import { createApp } from '@backstage/frontend-defaults';
import lookerCoreAdminPlugin from '@gcp-backstage/backstage-plugin-looker-core-admin';

export const app = createApp({
  features: [lookerCoreAdminPlugin],
});

// The page is served at /looker-core and has its navigation entry; change its path with the page extension's `path`.

// 2. Legacy frontend system: mount the routed page in your app's routes, and link to it from your sidebar.
//
//    import { LookerCoreAdminPage } from '@gcp-backstage/backstage-plugin-looker-core-admin';
//    <Route path="/looker-core" element={<LookerCoreAdminPage />} />
