/**
 * The page of the plugin in both frontend systems. Its views are told apart by the query (`?view=`); a view is
 * offered only to those whose permissions allow it, and a direct visit tells the others why.
 */
import { useApi } from '@backstage/core-plugin-api';
import { Box, Flex, Text } from '@backstage/ui';
import type { LookerContext } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { lookerApiRef } from '../api';
import { AdminPage } from './AdminPage';
import { ApprovalsPage } from './ApprovalsPage';
import { MyAccessPage } from './MyAccessPage';
import { NoAccess, NotThisView, ReadState, ShadowBanner } from './states';
import { useLoad } from './useLoad';
import { ViewLink } from './ViewLink';

interface View {
  id: string;
  label: string;
  allowed: (
    permissions: LookerContext['permissions'],
    context: LookerContext,
  ) => boolean;
  render: (context: LookerContext) => JSX.Element;
}

const HOME: View = {
  id: '',
  label: 'My access',
  allowed: p => p.request || p.readRequests,
  render: context => <MyAccessPage context={context} />,
};

const APPROVALS: View = {
  id: 'approvals',
  label: 'Approvals',
  allowed: (p, context) => p.approve && (context.decides || p.manage),
  render: context => <ApprovalsPage context={context} />,
};

const ADMIN: View = {
  id: 'admin',
  label: 'Administration',
  allowed: p => p.report || p.readAdmin,
  render: context => <AdminPage context={context} />,
};

export const VIEWS: View[] = [HOME, APPROVALS, ADMIN];

export function LookerCorePage(props: {
  views?: View[];
  /** The app shows the title of the page itself (new frontend system). */
  headed?: boolean;
}) {
  const api = useApi(lookerApiRef);
  const [params] = useSearchParams();
  const load = useLoad(useCallback(() => api.getContext(), [api]));
  const wanted = params.get('view') ?? '';
  return (
    <Box as="main" p={{ initial: '3', md: '5' }}>
      <Flex direction="column" gap="4">
        {!props.headed && (
          <Text as="h1" variant="title-small">
            Looker access
          </Text>
        )}
        <ReadState what="Looker access" load={load}>
          {context => {
            const views = (props.views ?? VIEWS).filter(v =>
              v.allowed(context.permissions, context),
            );
            // Without a view asked for, the first one the user may open; one asked for is that one, or says why not.
            const view = wanted ? views.find(v => v.id === wanted) : views[0];
            const refused = wanted !== '' && !view;
            return (
              <>
                {context.shadowMode && <ShadowBanner />}
                {(views.length > 1 || (refused && views.length > 0)) && (
                  <nav aria-label="Looker pages">
                    <Flex gap="2" style={{ flexWrap: 'wrap' }}>
                      {views.map(v => (
                        <ViewLink
                          key={v.id}
                          search={v.id ? `?view=${v.id}` : ''}
                          current={v === view}
                        >
                          {v.label}
                        </ViewLink>
                      ))}
                    </Flex>
                  </nav>
                )}
                {view && view.render(context)}
                {refused && <NotThisView />}
                {!view && !refused && <NoAccess />}
              </>
            );
          }}
        </ReadState>
      </Flex>
    </Box>
  );
}
