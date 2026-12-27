/** What waits (for an approver, a seat or a write), and "run now". */
import { useApi } from '@backstage/core-plugin-api';
import { Button, Flex, Text } from '@backstage/ui';
import { KpiTile } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type {
  AccessRequestDto,
  LookerContext,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useCallback, useState } from 'react';
import { lookerApiRef } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { day } from './format';
import { RunNow } from './RunNow';
import { Entry, EntryList, Section } from './Section';
import { ReadState } from './states';
import { groupLabel } from './text';
import { useLoad } from './useLoad';
import { useNotice } from './useNotice';

const HEADING = 'looker-unapplied';

export function WaitingView(props: { context: LookerContext }) {
  const api = useApi(lookerApiRef);
  const load = useLoad(
    useCallback(async () => {
      const [requests, groups] = await Promise.all([
        api.listAllRequests(),
        api.listGroups(),
      ]);
      return { requests, groups };
    }, [api]),
  );
  const [cancelled, setCancelled] = useState<AccessRequestDto>();
  const { notice, say, focus } = useNotice();

  return (
    <ReadState what="The waiting requests" load={load}>
      {({ requests, groups }) => {
        const count = (status: string) =>
          requests.filter(r => r.status === status).length;
        const unapplied = requests.filter(r => r.status === 'approved');
        return (
          <Flex direction="column" gap="4">
            <Flex gap="3" style={{ flexWrap: 'wrap' }}>
              <KpiTile
                label="Waiting for an approver"
                value={count('pending_approval')}
              />
              <KpiTile label="In the waiting list" value={count('queued')} />
              <KpiTile label="Approved, not applied" value={unapplied.length} />
            </Flex>
            {props.context.permissions.manage && (
              <Section title="Apply what waits">
                <RunNow context={props.context} onDone={load.reload} />
              </Section>
            )}
            {notice}
            <Section title="Approved, not applied yet" headingId={HEADING}>
              {unapplied.length === 0 ? (
                <Text as="p">Nothing is waiting to be applied.</Text>
              ) : (
                <EntryList>
                  {unapplied.map(r => {
                    const label = groupLabel(r.groupId, groups, props.context);
                    return (
                      <Entry
                        key={r.id}
                        title={label}
                        facts={[
                          ['For', r.targetEmail],
                          [
                            'Kind',
                            r.requestType === 'revoke'
                              ? 'Removal'
                              : 'Access to give',
                          ],
                          ['Approved on', day(r.decidedAt)],
                        ]}
                      >
                        {props.context.permissions.manage &&
                        r.requestType !== 'revoke' ? (
                          <Button
                            variant="secondary"
                            aria-label={`Cancel the request: ${r.targetEmail}, ${label}`}
                            onPress={() => setCancelled(r)}
                          >
                            Cancel the request
                          </Button>
                        ) : null}
                      </Entry>
                    );
                  })}
                </EntryList>
              )}
            </Section>
            {cancelled && (
              <ConfirmDialog
                title="Cancel this request?"
                effect={`${cancelled.targetEmail} does not get the access, and the seat it kept is freed. They read your reason.`}
                confirm="Cancel the request"
                reason={{ label: 'Reason' }}
                onConfirm={reason => api.cancelRequest(cancelled.id, reason)}
                onDone={() => {
                  setCancelled(undefined);
                  say('Request cancelled.');
                  load.reload();
                }}
                onRefused={load.reload}
                onClose={refused => {
                  setCancelled(undefined);
                  if (refused) focus(HEADING);
                }}
              />
            )}
          </Flex>
        );
      }}
    </ReadState>
  );
}
