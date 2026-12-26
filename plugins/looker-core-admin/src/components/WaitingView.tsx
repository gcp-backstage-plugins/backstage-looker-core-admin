/** What waits (for an approver, a seat or a write), and "run now". */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Button, Flex, Text } from '@backstage/ui';
import { KpiTile } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type {
  AccessRequestDto,
  LookerContext,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useCallback, useState } from 'react';
import { lookerApiRef } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { day, errorText, type ErrorText } from './format';
import { Entry, EntryList, Section } from './Section';
import { ReadState } from './states';
import { groupLabel } from './text';
import { useLoad } from './useLoad';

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
  const [started, setStarted] = useState<string>();
  const [failed, setFailed] = useState<ErrorText>();
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    setStarted(undefined);
    setFailed(undefined);
    try {
      await api.runSync();
      setStarted(
        'Started. What it applied is in the audit log; read this page again in a moment.',
      );
    } catch (e) {
      setFailed(errorText(e));
    }
    setBusy(false);
  };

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
                <Text as="p">
                  Nothing retries by itself yet. This retries the approved
                  requests and serves the waiting list.
                </Text>
                <Flex>
                  <Button isPending={busy} onPress={run}>
                    Run now
                  </Button>
                </Flex>
                <div role="status">
                  {started && <Alert status="success" icon title={started} />}
                </div>
                {failed && (
                  <Alert
                    role="alert"
                    status="danger"
                    icon
                    title={`${failed.message} (${failed.code})`}
                  />
                )}
              </Section>
            )}
            <Section title="Approved, not applied yet">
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
                  load.reload();
                }}
                onClose={() => setCancelled(undefined)}
              />
            )}
          </Flex>
        );
      }}
    </ReadState>
  );
}
