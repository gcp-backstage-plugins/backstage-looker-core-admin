/**
 * A team's seats on its catalog page: the card (figures) and the tab (members, and replacing one). Only what the
 * signed-in user may know is shown: the server leaves the rest out.
 */
import { useApi } from '@backstage/core-plugin-api';
import { useEntity } from '@backstage/plugin-catalog-react';
import {
  Alert,
  Button,
  Card,
  CardBody,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Flex,
  Text,
  TextField,
} from '@backstage/ui';
import { EmptyState } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type {
  LookerContext,
  TeamSeats,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { CSSProperties, FormEvent, useCallback, useState } from 'react';
import { lookerApiRef } from '../api';
import { teamOf } from '../entity';
import { lastActivity } from './activity';
import { ChoiceField } from './ChoiceField';
import { DataTable } from './DataTable';
import { money } from './figures';
import { day, errorText, type ErrorText, fieldErrors, plural } from './format';
import { Section } from './Section';
import { ReadState, ShadowBanner } from './states';
import { groupLabel, words } from './text';
import { useLoad } from './useLoad';
import { useNotice } from './useNotice';

type Group = TeamSeats['groups'][number];

function useTeam() {
  const api = useApi(lookerApiRef);
  const { entity } = useEntity();
  const load = useLoad(
    useCallback(async () => {
      const team = teamOf(entity);
      const [context, seats] = await Promise.all([
        api.getContext(),
        team
          ? api.getTeamSeats(team)
          : Promise.resolve({ groups: [], hidden: 0 }),
      ]);
      return { context, seats };
    }, [api, entity]),
  );
  return load;
}

const figures = (group: Group, currency?: string) =>
  [
    !group.seatCap
      ? plural(group.seats, 'seat')
      : `${group.seats} of ${group.seatCap} seats${
          group.seats >= group.seatCap ? ', full' : ''
        }`,
    group.monthlyCost === null
      ? 'not priced'
      : `cost a month: ${money(group.monthlyCost, currency)}`,
    group.idleOver30 > 0 ? `${group.idleOver30} idle over 30 days` : null,
    group.activityNotRead
      ? `activity not read for ${plural(group.activityNotRead, 'seat')}`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

function Hidden(props: { seats: TeamSeats }) {
  const { groups, hidden } = props.seats;
  if (groups.length > 0) {
    return hidden > 0 ? (
      <Text as="p">
        {plural(hidden, 'more group')} of this team{' '}
        {hidden === 1 ? 'is' : 'are'} not shown to you.
      </Text>
    ) : null;
  }
  return hidden > 0 ? (
    <EmptyState
      title="You have no access to this team's seats"
      description="Its manager, the administrators and the reporting readers see them."
    />
  ) : (
    <EmptyState title="No managed group for this entity" />
  );
}

export function EntityLookerCoreCard() {
  const load = useTeam();
  return (
    <Card>
      <CardBody>
        <Section title="Looker seats">
          <ReadState what="Looker seats" load={load}>
            {({ context, seats }) => (
              <Flex direction="column" gap="2">
                <Hidden seats={seats} />
                {seats.groups.map(g => (
                  <Text as="p" key={g.id}>
                    <strong>{groupLabel(g.id, [g], context)}</strong>:{' '}
                    {figures(g, context.currency)}
                  </Text>
                ))}
              </Flex>
            )}
          </ReadState>
        </Section>
      </CardBody>
    </Card>
  );
}

const NOTHING = 'Shadow mode: nothing is applied.';

function ReplaceDialog(props: {
  group: Group;
  label: string;
  shadow: boolean;
  onClose: (refused: boolean) => void;
  onRefused: () => void;
  onDone: (status: string) => void;
}) {
  const api = useApi(lookerApiRef);
  const [outgoing, setOutgoing] = useState('');
  const [incoming, setIncoming] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorText>();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const request = await api.replaceMember({
        groupId: props.group.id,
        outgoingUserEmail: outgoing,
        incomingUserEmail: incoming.trim(),
        reason: reason.trim(),
      });
      props.onDone(request.status);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
      props.onRefused();
    }
  };
  return (
    <Dialog
      isOpen
      onOpenChange={open => {
        if (!open && !busy) props.onClose(!!error);
      }}
      width={520}
    >
      <DialogHeader>Replace a member</DialogHeader>
      <DialogBody>
        <form
          id="looker-replace"
          onSubmit={submit}
          // The library's "(Required)" lacks contrast on the dark dialog: it takes the main text colour.
          style={
            { '--bui-fg-secondary': 'var(--bui-fg-primary)' } as CSSProperties
          }
        >
          <Flex direction="column" gap="3">
            <Text as="p">
              {props.shadow
                ? `${NOTHING} The new member would take the seat in ${props.label}, and the old one would then be removed.`
                : `The new member takes the seat in ${props.label}; the old one is then removed. The team keeps its seat.`}{' '}
              Nobody is notified: tell both people yourself.
            </Text>
            <ChoiceField
              label="Member who leaves"
              value={outgoing}
              onChange={setOutgoing}
              isRequired
              options={(props.group.members ?? []).map(m => ({
                id: m.userEmail,
                label: m.userEmail,
              }))}
            />
            <TextField
              label="E-mail of the new member"
              type="email"
              value={incoming}
              onChange={setIncoming}
              isRequired
            />
            <TextField
              label="Reason"
              value={reason}
              onChange={setReason}
              isRequired
            />
            {error && (
              <Alert
                role="alert"
                status="danger"
                icon
                title={[
                  words(error.code),
                  fieldErrors(error) || error.message,
                  `(${error.code})`,
                ].join(' ')}
              />
            )}
          </Flex>
        </form>
      </DialogBody>
      <DialogFooter>
        <Button
          variant="secondary"
          isDisabled={busy}
          onPress={() => props.onClose(!!error)}
        >
          Cancel
        </Button>
        <Button type="submit" form="looker-replace" isPending={busy}>
          Replace
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

const headingOf = (group: Group) => `looker-team-${group.id}`;

/** What became of a replacement, in words. */
function replaced(
  status: string,
  shadow: boolean,
): [string, 'success' | 'warning'] {
  if (status === 'failed' || status === 'rejected') {
    return ['The replacement was not made: the request was closed.', 'warning'];
  }
  if (shadow) return [`Recorded. ${NOTHING}`, 'success'];
  if (status === 'provisioned') return ['Replaced.', 'success'];
  return ['Sent: the replacement is not applied yet.', 'success'];
}

function Members(props: {
  context: LookerContext;
  group: Group;
  onReplace: () => void;
}) {
  const { group, context } = props;
  const label = groupLabel(group.id, [group], context);
  return (
    <Section title={label} headingId={headingOf(group)}>
      <Text as="p">{figures(group, context.currency)}</Text>
      {group.members && group.members.length > 0 && (
        <DataTable
          label={`Members: ${label}`}
          columns={['Member', 'Since', 'Last activity']}
          rows={group.members.map(m => ({
            id: m.userEmail,
            cells: [m.userEmail, day(m.provisionedAt), lastActivity(m)],
          }))}
        />
      )}
      {group.canReplace && (group.members?.length ?? 0) > 0 && (
        <Flex>
          <Button
            variant="secondary"
            aria-label={`Replace a member: ${label}`}
            onPress={props.onReplace}
          >
            Replace a member
          </Button>
        </Flex>
      )}
    </Section>
  );
}

export function EntityLookerCoreContent() {
  const load = useTeam();
  const [replacing, setReplacing] = useState<Group>();
  const { notice, say, focus } = useNotice();
  return (
    <Flex direction="column" gap="4">
      <ReadState what="Looker seats" load={load}>
        {({ context, seats }) => {
          const shadowed = (group: Group) =>
            context.shadowMode ||
            !!context.environments.find(e => e.id === group.env)?.shadowMode;
          return (
            <Flex direction="column" gap="4">
              {context.shadowMode && <ShadowBanner />}
              {notice}
              <Hidden seats={seats} />
              {seats.groups.map(g => (
                <Members
                  key={g.id}
                  context={context}
                  group={g}
                  onReplace={() => setReplacing(g)}
                />
              ))}
              {replacing && (
                <ReplaceDialog
                  group={replacing}
                  label={groupLabel(replacing.id, [replacing], context)}
                  shadow={shadowed(replacing)}
                  onClose={refused => {
                    setReplacing(undefined);
                    if (refused) focus(headingOf(replacing));
                  }}
                  onRefused={load.reload}
                  onDone={status => {
                    setReplacing(undefined);
                    say(...replaced(status, shadowed(replacing)));
                    load.reload();
                  }}
                />
              )}
            </Flex>
          );
        }}
      </ReadState>
    </Flex>
  );
}
