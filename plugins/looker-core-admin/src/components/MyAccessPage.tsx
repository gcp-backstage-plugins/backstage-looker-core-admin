/** *My access*: one's seats, one's requests with their place, and the form that asks for more. */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Button, Flex, Link, Text } from '@backstage/ui';
import {
  EmptyState,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type {
  AccessRequestDto,
  LookerContext,
  ManagedGroup,
  MeResponse,
  SeatDto,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useCallback, useState } from 'react';
import { lookerApiRef } from '../api';
import { lastActivity } from './activity';
import { AskForAccess } from './AskForAccess';
import { ConfirmDialog } from './ConfirmDialog';
import { Environments } from './Environments';
import { day } from './format';
import { Entry, EntryList, Section } from './Section';
import { ReadState } from './states';
import { useNotice } from './useNotice';
import { groupLabel, REQUEST_STATUS, words } from './text';
import { useLoad } from './useLoad';

const OPEN = ['pending_approval', 'queued', 'approved'];
const RECENT = 10;

type Asked =
  | { kind: 'withdraw'; request: AccessRequestDto }
  | { kind: 'revoke'; seat: SeatDto };

export function MyAccessPage(props: { context: LookerContext }) {
  const api = useApi(lookerApiRef);
  const load = useLoad(
    useCallback(async () => {
      const [me, groups] = await Promise.all([api.getMe(), api.listGroups()]);
      return { me, groups };
    }, [api]),
  );
  return (
    <ReadState what="Your access" load={load}>
      {data => (
        <Content context={props.context} {...data} reload={load.reload} />
      )}
    </ReadState>
  );
}

function Content(props: {
  context: LookerContext;
  me: MeResponse;
  groups: ManagedGroup[];
  reload: () => void;
}) {
  const { context, me, groups } = props;
  const api = useApi(lookerApiRef);
  const [asked, setAsked] = useState<Asked>();
  const { notice, say, focus } = useNotice();
  const envOf = (groupId: string) =>
    context.environments.find(
      e => e.id === groups.find(g => g.id === groupId)?.env,
    );
  const shadowed = (groupId: string) =>
    context.shadowMode || !!envOf(groupId)?.shadowMode;
  const removing = new Set(
    me.requests
      .filter(r => r.requestType === 'revoke' && r.status === 'approved')
      .filter(r => r.targetEmail === me.email)
      .map(r => r.groupId),
  );
  /** Who may accept a waiting request, by role. */
  const decider = (groupId: string) => {
    const group = groups.find(g => g.id === groupId);
    const tier = context.tiers.find(t => t.id === group?.roleTier);
    return tier?.managerApproves && group?.managerEmail
      ? `The manager of this group (${group.managerEmail}) or a default approver`
      : 'A default approver';
  };
  // Cancelled, the dialog gives the focus back to its button; after a refusal that button may be gone.
  const close = (section: string) => (refused: boolean) => {
    setAsked(undefined);
    if (refused) focus(section);
  };
  const label = (groupId: string) => groupLabel(groupId, groups, context);
  const newest = [...me.requests].reverse();
  const open = newest.filter(r => OPEN.includes(r.status));
  const closed = newest.filter(r => !OPEN.includes(r.status)).slice(0, RECENT);

  const request = (r: AccessRequestDto) => {
    const [tone, status] = REQUEST_STATUS[r.status] ?? ['grey', r.status];
    const mine = r.targetEmail === me.email;
    const facts: Array<[string, React.ReactNode]> = [
      ['Status', <StatusChip status={tone} label={status} />],
      ['Asked on', day(r.createdAt)],
    ];
    if (r.requestType === 'revoke') facts.push(['Kind', 'Removal of a seat']);
    if (r.requestType === 'replace') facts.push(['Kind', 'Replacement']);
    if (r.status === 'pending_approval') {
      facts.push(['Who decides', decider(r.groupId)]);
    }
    if (!mine) facts.push(['For', r.targetEmail]);
    if (r.status === 'queued' && r.queuePosition) {
      facts.push(['Place in the waiting list', r.queuePosition]);
    }
    if (r.status === 'queued' && r.capBelowHeld) {
      facts.push([
        'Why it does not move',
        'the limit is now below the seats already held: no seat comes free until enough are given up.',
      ]);
    }
    if (r.reason) facts.push(['Reason', words(r.reason)]);
    return (
      <Entry key={r.id} title={label(r.groupId)} facts={facts}>
        {context.permissions.request &&
        (r.status === 'pending_approval' || r.status === 'queued') ? (
          <Button
            variant="secondary"
            aria-label={`Withdraw the request for ${label(r.groupId)}`}
            onPress={() => setAsked({ kind: 'withdraw', request: r })}
          >
            Withdraw
          </Button>
        ) : null}
      </Entry>
    );
  };

  return (
    <Flex direction="column" gap="5">
      <Alert
        status="info"
        icon
        title="Come back here to see where a request stands."
      />
      {notice}
      <Section title="My seats" headingId="looker-my-seats">
        {me.seats.length === 0 ? (
          <EmptyState
            title="You have no seat yet"
            description="Ask for access below."
          />
        ) : (
          <EntryList>
            {me.seats.map(seat => {
              const env = context.environments.find(
                e => e.id === groups.find(g => g.id === seat.groupId)?.env,
              );
              return (
                <Entry
                  key={seat.id}
                  title={label(seat.groupId)}
                  facts={[
                    ['Since', day(seat.provisionedAt)],
                    ['Last activity', lastActivity(seat)],
                  ]}
                >
                  {env && (
                    <Link
                      href={env.url}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`Open Looker for ${label(seat.groupId)}`}
                    >
                      Open Looker
                    </Link>
                  )}
                  {removing.has(seat.groupId) && (
                    <Text>Its removal is waiting to be applied.</Text>
                  )}
                  {context.permissions.request &&
                    !removing.has(seat.groupId) && (
                      <Button
                        variant="secondary"
                        aria-label={`Give up this seat: ${label(seat.groupId)}`}
                        onPress={() => setAsked({ kind: 'revoke', seat })}
                      >
                        Give up this seat
                      </Button>
                    )}
                </Entry>
              );
            })}
          </EntryList>
        )}
      </Section>
      <Section title="My open requests" headingId="looker-my-requests">
        {open.length === 0 ? (
          <Text as="p">No request is waiting.</Text>
        ) : (
          <EntryList>{open.map(request)}</EntryList>
        )}
      </Section>
      {context.permissions.request && (
        <Section title="Ask for access">
          <AskForAccess
            context={context}
            groups={groups}
            onSent={props.reload}
          />
        </Section>
      )}
      {closed.length > 0 && (
        <Section title="Recently closed requests">
          <EntryList>{closed.map(request)}</EntryList>
        </Section>
      )}
      <Environments context={context} />
      {asked?.kind === 'withdraw' && (
        <ConfirmDialog
          title="Withdraw this request?"
          effect={`Your request for ${label(
            asked.request.groupId,
          )} is closed. You can ask again.`}
          confirm="Withdraw"
          onConfirm={() => api.withdrawRequest(asked.request.id)}
          onDone={() => {
            setAsked(undefined);
            say('Request withdrawn.');
            props.reload();
          }}
          onRefused={props.reload}
          onClose={close('looker-my-requests')}
        />
      )}
      {asked?.kind === 'revoke' && (
        <ConfirmDialog
          title="Give up this seat?"
          effect={
            shadowed(asked.seat.groupId)
              ? `Shadow mode: nothing is applied. Your access to ${label(
                  asked.seat.groupId,
                )} would be removed, and the seat would go to the next person waiting.`
              : `You lose access to ${label(
                  asked.seat.groupId,
                )}. The seat goes to the next person waiting.`
          }
          confirm="Give up the seat"
          reason={{
            label: 'Why',
            minLength: context.minJustificationLength,
          }}
          onConfirm={reason =>
            api.createRequest({
              requestType: 'revoke',
              groupId: asked.seat.groupId,
              justification: reason,
            })
          }
          onDone={() => {
            setAsked(undefined);
            say(
              shadowed(asked.seat.groupId)
                ? 'Recorded. Shadow mode: nothing is applied, the seat stays.'
                : 'Recorded. See "My open requests" until it is applied.',
            );
            props.reload();
          }}
          onRefused={props.reload}
          onClose={close('looker-my-seats')}
        />
      )}
    </Flex>
  );
}
