/** *Approvals*: the requests the signed-in user may decide, with the seats taken against the caps. */
import { useApi } from '@backstage/core-plugin-api';
import { Button, Flex, Text } from '@backstage/ui';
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
import { groupLabel, words } from './text';
import { useLoad } from './useLoad';
import { useNotice } from './useNotice';

type Item = ApprovalsResponse['items'][number];
const ALL = 'all';
const HEADING = 'looker-approvals';
const NOTHING = 'Shadow mode: nothing is applied.';

/** "3 of 5, full", or the count alone without a cap. */
export function taken(used: number, cap: number | undefined): string {
  if (!cap) return `${used}, no cap`;
  return `${used} of ${cap}${used >= cap ? ', full' : ''}`;
}

/** What became of an approved request, in words, and whether it is what was wanted. */
export function approved(
  request: { status: string; reason?: string | null },
  shadow: boolean,
): [string, 'success' | 'warning'] {
  const why = request.reason ? ` ${words(request.reason)}` : '';
  if (request.status === 'failed') {
    return [
      `Approved, but the access could not be given: the request failed.${why}`,
      'warning',
    ];
  }
  if (request.status === 'rejected') {
    return [`Not approved: the request was refused.${why}`, 'warning'];
  }
  if (request.status === 'queued') {
    const waiting =
      'Approved: the group is full, the request joined the waiting list.';
    return [shadow ? `${waiting} ${NOTHING}` : waiting, 'success'];
  }
  if (shadow) return [`Approved. ${NOTHING}`, 'success'];
  if (request.status === 'approved') {
    return ['Approved. The access is not applied yet.', 'success'];
  }
  if (request.status === 'provisioned') {
    return ['Approved: access given.', 'success'];
  }
  // A status this page does not know: nothing is promised about the access.
  return ['Approved.', 'success'];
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
  const { notice, say, focus } = useNotice();
  const shadowed = (item: Item) =>
    context.shadowMode ||
    !!context.environments.find(e => e.id === item.group.env)?.shadowMode;
  // Tiers whose requests a group manager does not decide: said, so that an empty list is understood.
  const closed = context.tiers
    .filter(t => t.requiresApproval && t.managerApproves === false)
    .map(t => t.displayName);
  const close = (refused: boolean) => {
    setAsked(undefined);
    if (refused) focus(HEADING);
  };
  const shown = items.filter(i => env === ALL || i.group.env === env);
  const label = (item: Item) =>
    groupLabel(item.group.id, [item.group], context);

  return (
    <Flex direction="column" gap="3">
      {notice}
      <Section
        title={`Waiting for your decision (${shown.length})`}
        headingId={HEADING}
      >
        {closed.length > 0 && (
          <Text as="p">
            {closed.join(', ')}: decided by a default approver, not by the group
            manager.
          </Text>
        )}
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
                    ...(request.ticketRef
                      ? [['Ticket', request.ticketRef] as [string, string]]
                      : []),
                    ['Seats in this group', taken(seats.used, seats.cap)],
                    ...(seats.tierUsed === undefined
                      ? []
                      : [
                          [
                            'Seats of this tier',
                            taken(seats.tierUsed, seats.tierCap),
                          ] as [string, string],
                        ]),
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
          effect={
            shadowed(asked.item)
              ? `${NOTHING} ${
                  asked.item.request.targetEmail
                } would get a seat in ${label(
                  asked.item,
                )} if one is free, else a place in the waiting list.`
              : `${asked.item.request.targetEmail} gets a seat in ${label(
                  asked.item,
                )} if one is free, else a place in the waiting list.`
          }
          confirm="Approve"
          onConfirm={async () => {
            const r = await api.approveRequest(asked.item.request.id);
            say(...approved(r, shadowed(asked.item)));
          }}
          onDone={() => {
            setAsked(undefined);
            props.reload();
          }}
          onRefused={props.reload}
          onClose={close}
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
            say('Rejected.');
          }}
          onDone={() => {
            setAsked(undefined);
            props.reload();
          }}
          onRefused={props.reload}
          onClose={close}
        />
      )}
    </Flex>
  );
}
