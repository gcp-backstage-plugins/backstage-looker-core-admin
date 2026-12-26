/** *Approvals*: the requests the signed-in user may decide, with the seats taken against the caps. */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Button, Flex } from '@backstage/ui';
import { EmptyState } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type {
  ApprovalsResponse,
  LookerContext,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useCallback, useState } from 'react';
import { lookerApiRef } from '../api';
import { ChoiceField } from './ChoiceField';
import { ConfirmDialog } from './ConfirmDialog';
import { day } from './format';
import { Entry, EntryList, Section } from './Section';
import { ReadState } from './states';
import { groupLabel } from './text';
import { useLoad } from './useLoad';

type Item = ApprovalsResponse['items'][number];
const ALL = 'all';

/** "3 of 5, full", or the count alone without a cap. */
export function taken(used: number, cap: number | undefined): string {
  if (cap === undefined) return `${used}, no cap`;
  return `${used} of ${cap}${used >= cap ? ', full' : ''}`;
}

/** What became of an approved request, in words. */
function approvedText(status: string): string {
  if (status === 'queued') {
    return 'Approved: the group is full, the request joined the waiting list.';
  }
  if (status === 'approved') return 'Approved. The access is not applied yet.';
  return 'Approved: access given.';
}

export function ApprovalsPage(props: { context: LookerContext }) {
  const api = useApi(lookerApiRef);
  const load = useLoad(useCallback(() => api.listApprovals(), [api]));
  return (
    <ReadState what="The waiting requests" load={load}>
      {items => (
        <Content context={props.context} items={items} reload={load.reload} />
      )}
    </ReadState>
  );
}

function Content(props: {
  context: LookerContext;
  items: Item[];
  reload: () => void;
}) {
  const { context, items } = props;
  const api = useApi(lookerApiRef);
  const [env, setEnv] = useState(ALL);
  const [asked, setAsked] = useState<{ approve: boolean; item: Item }>();
  const [done, setDone] = useState<string>();
  const shown = items.filter(i => env === ALL || i.group.env === env);
  const label = (item: Item) =>
    groupLabel(item.group.id, [item.group], context);

  return (
    <Flex direction="column" gap="3">
      <div role="status">
        {done && <Alert status="success" icon title={done} />}
      </div>
      <Section title={`Waiting for your decision (${shown.length})`}>
        {context.environments.length > 1 && (
          <ChoiceField
            style={{ maxWidth: 320 }}
            label="Show environment"
            value={env}
            onChange={setEnv}
            options={[
              { id: ALL, label: 'All environments' },
              ...context.environments.map(e => ({ id: e.id, label: e.name })),
            ]}
          />
        )}
        {shown.length === 0 ? (
          <EmptyState
            title="Nothing to decide"
            description="New requests are not announced yet: come back here to look."
          />
        ) : (
          <EntryList>
            {shown.map(item => {
              const { request, seats } = item;
              const who = `${request.targetEmail}, ${label(item)}`;
              return (
                <Entry
                  key={request.id}
                  title={label(item)}
                  facts={[
                    ['For', request.targetEmail],
                    ['Asked by', request.requesterEmail],
                    ['Asked on', day(request.createdAt)],
                    ['Why', request.justification ?? 'Not given'],
                    ['Seats in this group', taken(seats.used, seats.cap)],
                    [
                      'Seats of this tier',
                      taken(seats.tierUsed, seats.tierCap),
                    ],
                  ]}
                >
                  <Button
                    aria-label={`Approve: ${who}`}
                    onPress={() => setAsked({ approve: true, item })}
                  >
                    Approve
                  </Button>
                  <Button
                    variant="secondary"
                    aria-label={`Reject: ${who}`}
                    onPress={() => setAsked({ approve: false, item })}
                  >
                    Reject
                  </Button>
                </Entry>
              );
            })}
          </EntryList>
        )}
      </Section>
      {asked?.approve && (
        <ConfirmDialog
          title="Approve this request?"
          effect={`${asked.item.request.targetEmail} gets a seat in ${label(
            asked.item,
          )} if one is free, else a place in the waiting list.`}
          confirm="Approve"
          onConfirm={async () => {
            const r = await api.approveRequest(asked.item.request.id);
            setDone(approvedText(r.status));
          }}
          onDone={() => {
            setAsked(undefined);
            props.reload();
          }}
          onClose={() => setAsked(undefined)}
        />
      )}
      {asked && !asked.approve && (
        <ConfirmDialog
          title="Reject this request?"
          effect={`${asked.item.request.targetEmail} does not get the seat. They read your reason.`}
          confirm="Reject"
          reason={{ label: 'Reason (the requester reads it)' }}
          onConfirm={async reason => {
            await api.rejectRequest(asked.item.request.id, reason);
            setDone('Rejected.');
          }}
          onDone={() => {
            setAsked(undefined);
            props.reload();
          }}
          onClose={() => setAsked(undefined)}
        />
      )}
    </Flex>
  );
}
