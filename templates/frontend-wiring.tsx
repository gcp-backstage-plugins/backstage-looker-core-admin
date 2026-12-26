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

// 3. The catalog card and tab, offered on entities annotated `looker-core.io/domain` or
//    `looker-core.io/managed-groups` (templates/catalog-entities.example.yaml).
//    New frontend system: nothing to do, the plugin brings them.
//    Legacy frontend system, in packages/app/src/components/catalog/EntityPage.tsx:
//
//    import { EntityLayout, EntitySwitch } from '@backstage/plugin-catalog';
//    import {
//      EntityLookerCoreCard,
//      EntityLookerCoreContent,
//      isLookerEntity,
//    } from '@gcp-backstage/backstage-plugin-looker-core-admin';
//    <EntitySwitch>
//      <EntitySwitch.Case if={isLookerEntity}>
//        <EntityLookerCoreCard />
//      </EntitySwitch.Case>
//    </EntitySwitch>
//    <EntityLayout.Route path="/looker" title="Looker" if={isLookerEntity}>
//      <EntityLookerCoreContent />
//    </EntityLayout.Route>
