/** Ask for a seat for oneself, with the answer of the rules shown before the request is sent. */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Button, Flex, TextAreaField, TextField } from '@backstage/ui';
import type {
  AccessRequestDto,
  LookerContext,
  ManagedGroup,
  PreviewResponse,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { FormEvent, useEffect, useState } from 'react';
import { lookerApiRef } from '../api';
import { ChoiceField } from './ChoiceField';
import { errorText, type ErrorText, fieldErrors, plural } from './format';
import { words } from './text';

const NOTHING = 'Shadow mode: nothing is applied.';

const OPEN = 'See "My open requests" for where it stands.';
const CLOSED = 'See "Recently closed requests".';

const NO_DATE = 'No date can be given: a seat comes when one is freed.';

/** What became of a request just sent, and where the page shows it; it may have ended at once. */
export function sentText(
  request: AccessRequestDto,
  shadow: boolean,
): { text: string; tone: 'success' | 'warning' } {
  const why = request.reason ? words(request.reason) : undefined;
  const place = request.queuePosition
    ? `, number ${request.queuePosition}`
    : '';
  const [first, ...rest]: Array<string | undefined> = {
    queued: [`Sent: you are in the waiting list${place}.`, OPEN, NO_DATE],
    pending_approval: ['Sent.', OPEN],
    approved: ['Sent.', OPEN],
    provisioned: ['Sent: access given.', 'See "My seats".'],
    failed: [
      'Sent, but the access could not be given: the request failed.',
      why,
      CLOSED,
    ],
    rejected: ['Sent, but the request was refused.', why, CLOSED],
  }[request.status as string] ?? ['Sent.'];
  return {
    text: [first, shadow ? NOTHING : undefined, ...rest]
      .filter(Boolean)
      .join(' '),
    tone:
      request.status === 'failed' || request.status === 'rejected'
        ? 'warning'
        : 'success',
  };
}

/** The answer of the rules in words; in shadow mode it says first that nothing will change in Looker. */
export function outcomeText(preview: PreviewResponse, shadow: boolean): string {
  const text = expected(preview);
  return shadow && preview.outcome !== 'refused' ? `${NOTHING} ${text}` : text;
}

function expected(preview: PreviewResponse): string {
  if (preview.outcome === 'provision') {
    return 'You would get access right away: no approval is needed and a seat is free.';
  }
  if (preview.outcome === 'queue') {
    return `The group is full: you would be number ${preview.queuePosition} in the waiting list. ${NO_DATE}`;
  }
  if (preview.outcome === 'pending_approval') {
    return 'An approver would have to accept your request first.';
  }
  return `You cannot ask for this now. ${words(preview.reason ?? '')}`;
}

export function AskForAccess(props: {
  context: LookerContext;
  groups: ManagedGroup[];
  onSent: () => void;
}) {
  const { context, groups } = props;
  const api = useApi(lookerApiRef);
  const [env, setEnv] = useState('');
  const [groupId, setGroupId] = useState('');
  const [justification, setJustification] = useState('');
  const [ticket, setTicket] = useState('');
  const [answer, setAnswer] = useState<{
    of: string;
    preview?: PreviewResponse;
    error?: ErrorText;
  }>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<ReturnType<typeof sentText>>();
  const [failed, setFailed] = useState<ErrorText>();
  const least = context.minJustificationLength;

  useEffect(() => {
    let open = true;
    if (groupId) {
      api.previewRequest(groupId).then(
        preview => open && setAnswer({ of: groupId, preview }),
        e => open && setAnswer({ of: groupId, error: errorText(e) }),
      );
    }
    return () => {
      open = false;
    };
  }, [api, groupId, sent]);

  const current = answer?.of === groupId ? answer : undefined;
  const shadowed =
    context.shadowMode ||
    !!context.environments.find(e => e.id === env)?.shadowMode;
  const refused = current?.preview?.outcome === 'refused';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailed(undefined);
    setSent(undefined);
    try {
      const request = await api.createRequest({
        requestType: 'grant',
        groupId,
        justification: justification.trim(),
        ...(ticket.trim() ? { ticketRef: ticket.trim() } : {}),
      });
      setSent(sentText(request, shadowed));
      setGroupId('');
      setJustification('');
      setTicket('');
      props.onSent();
    } catch (e) {
      setFailed(errorText(e));
    }
    setBusy(false);
  };

  const inEnv = groups.filter(g => g.env === env);
  return (
    <form onSubmit={submit} style={{ maxWidth: 560 }}>
      <Flex direction="column" gap="3" align="stretch">
        <ChoiceField
          label="Environment"
          value={env}
          onChange={value => {
            setEnv(value);
            setGroupId('');
          }}
          isRequired
          options={context.environments.map(e => ({
            id: e.id,
            label: e.name,
          }))}
        />
        <ChoiceField
          label="Team and tier"
          value={groupId}
          onChange={setGroupId}
          isRequired
          options={inEnv.map(g => ({
            id: g.id,
            label: `${g.domain} · ${
              context.tiers.find(t => t.id === g.roleTier)?.displayName ??
              g.roleTier
            }`,
          }))}
        />
        <div role="status">
          {current?.preview && (
            <Alert
              status={refused ? 'warning' : 'info'}
              icon
              title={outcomeText(current.preview, shadowed)}
            />
          )}
          {current?.error && (
            <Alert
              status="warning"
              icon
              title={`The answer of the rules could not be read (${current.error.code}). You may still send the request.`}
            />
          )}
        </div>
        <TextAreaField
          label="Why you need this access"
          description={
            least > 1 ? `At least ${plural(least, 'character')}.` : undefined
          }
          value={justification}
          onChange={setJustification}
          isRequired
          validate={value =>
            value.trim().length >= least ||
            `Write at least ${plural(least, 'character')}.`
          }
        />
        <TextField
          label="Ticket reference (optional)"
          value={ticket}
          onChange={setTicket}
        />
        <Flex>
          <Button type="submit" isPending={busy} isDisabled={refused}>
            Send the request
          </Button>
        </Flex>
        <div role="status">
          {sent && <Alert status={sent.tone} icon title={sent.text} />}
        </div>
        {failed && (
          <Alert
            role="alert"
            status="danger"
            icon
            title={[
              words(failed.code),
              fieldErrors(failed) || failed.message,
              `(${failed.code})`,
            ].join(' ')}
          />
        )}
      </Flex>
    </form>
  );
}
