/**
 * *Existing members* (#112): who is in the groups without a seat, and what an administrator confirms. Nothing is
 * changed in Google: the plugin only records seats.
 */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Button, Flex, Text, TextAreaField } from '@backstage/ui';
import { KpiTile } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type {
  AdoptionLeftOut,
  LookerContext,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useCallback, useEffect, useState } from 'react';
import { lookerApiRef } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { DataTable } from './DataTable';
import { errorText, plural, type ErrorText } from './format';
import { PagedTable } from './PagedTable';
import { Section } from './Section';
import { ReadState } from './states';
import { groupLabel } from './text';
import { useLoad } from './useLoad';
import { useNotice } from './useNotice';

/** How often a run that goes on is read again. */
const EVERY_MS = 2_000;

const WHY: Record<AdoptionLeftOut['reason'], string> = {
  nested_group: 'A group inside the group: only direct members are read',
  service_account: 'Service account',
  not_a_user: 'Not a user account',
  external_domain: 'Outside the allowed e-mail domains',
  inactive_in_directory: 'Inactive in the directory',
  unknown_to_directory: 'Not confirmed by the directory',
  request_open: 'Has a request open, which settles it',
  removal_pending: 'A removal is still to be applied',
};

const FAILED: Record<string, string> = {
  interrupted: 'The last run was interrupted. Read the list again.',
  ALREADY_IMPORTED:
    'Another administrator imported since this list was read. Read it again.',
};

export function MembersView(props: { context: LookerContext }) {
  const api = useApi(lookerApiRef);
  const load = useLoad(
    useCallback(async () => {
      const [state, groups] = await Promise.all([
        api.getAdoption(),
        api.listGroups(),
      ]);
      return { state, groups };
    }, [api]),
  );
  const running = load.data?.state.state === 'running';
  const { reload } = load;
  useEffect(() => {
    if (!running) return undefined;
    // Each read is short: the work goes on whatever becomes of one of them.
    const timer = setInterval(reload, EVERY_MS);
    return () => clearInterval(timer);
  }, [running, reload]);
  const [left, setLeft] = useState('');
  /** What is being confirmed is kept as it was read: the page behind may move on while the dialog is open. */
  const [asking, setAsking] = useState<
    | { kind: 'undo' }
    | {
        kind: 'adopt';
        digest: string;
        exclude: string[];
        seats: number;
        passed: number;
      }
  >();
  const [failed, setFailed] = useState<ErrorText>();
  const { notice, say } = useNotice();
  const exclude = left
    .split(/[\s,;]+/)
    .map(a => a.trim().toLowerCase())
    .filter(Boolean);

  const read = async () => {
    setFailed(undefined);
    try {
      await api.prepareAdoption();
    } catch (e) {
      setFailed(errorText(e));
    }
    await load.reload();
  };

  return (
    <ReadState what="The members without a seat" load={load}>
      {({ state, groups }) => {
        const label = (id: string) => groupLabel(id, groups, props.context);
        const tierName = (id: string) =>
          props.context.tiers.find(t => t.id === id)?.displayName ?? id;
        const close = () => setAsking(undefined);
        const preview = state.state === 'prepared' ? state.preview : undefined;
        const members =
          preview?.members.filter(m => !exclude.includes(m.email)) ?? [];
        const listed = new Set(preview?.members.map(m => m.email));
        const unmatched = exclude.filter(a => !listed.has(a));
        const caps = [
          ...(preview?.groups ?? []).map(g => ({ ...g, name: label(g.id) })),
          ...(preview?.tiers ?? []).map(t => ({
            ...t,
            name: `All ${tierName(t.id)} seats`,
          })),
        ].filter(c => c.over > 0 || (c.toImport > 0 && c.cap !== null));
        const passed = caps.filter(c => c.over > 0).length;
        return (
          <Flex direction="column" gap="4">
            <Text as="p">
              People who were in the groups before the plugin have no seat: no
              cap and no inactivity counts them. Giving them one changes nothing
              in Google and e-mails nobody.
            </Text>
            {notice}
            {failed && (
              <Alert
                role="alert"
                status="danger"
                icon
                title={`${failed.message} (${failed.code})`}
              />
            )}
            <div role="status">
              {state.state === 'running' && (
                <Alert
                  status="info"
                  icon
                  title="Working. This can take a few minutes; the page follows it, and it goes on if you leave."
                />
              )}
              {state.state === 'done' && (
                <Alert
                  status="success"
                  icon
                  title={`${plural(state.imported ?? 0, 'seat')} recorded${
                    state.by ? ` by ${state.by}` : ''
                  }.${
                    state.unmatched?.length
                      ? ` Matched nobody, so left nobody out: ${state.unmatched.join(
                          ', ',
                        )}.`
                      : ''
                  }`}
                />
              )}
              {state.state === 'failed' && (
                <Alert
                  status="danger"
                  icon
                  title={
                    FAILED[state.error ?? ''] ??
                    `The last run failed (${state.error ?? 'unknown'}).`
                  }
                />
              )}
              {preview && state.changed && (
                <Alert
                  status="warning"
                  icon
                  title="The list changed before the import: nothing was imported. This is the new one."
                />
              )}
            </div>
            {state.state !== 'running' && (
              <Flex>
                <Button
                  variant="secondary"
                  isDisabled={load.stale}
                  onPress={read}
                >
                  {preview ? 'Read the list again' : 'Read who has no seat'}
                </Button>
              </Flex>
            )}
            {preview && (
              <>
                <Flex gap="3" style={{ flexWrap: 'wrap' }}>
                  <KpiTile
                    label="Without a seat"
                    value={preview.members.length}
                  />
                  <KpiTile label="Left out" value={preview.leftOut.length} />
                  <KpiTile
                    label="Already seated"
                    value={preview.alreadySeated}
                  />
                </Flex>
                {preview.unreadGroups.length > 0 && (
                  <Alert
                    status="warning"
                    icon
                    title={`Not read, so not listed: ${preview.unreadGroups
                      .map(label)
                      .join('; ')}.`}
                  />
                )}
                {preview.severalGroups.length > 0 && (
                  <Alert
                    status="info"
                    icon
                    title={`${plural(
                      preview.severalGroups.length,
                      'account',
                    )} in several groups: a seat in each, counted in each.`}
                  />
                )}
                {caps.length > 0 && (
                  <Section title="Against the caps">
                    <DataTable
                      label="Against the caps"
                      columns={['Limit', 'Cap', 'Seats now', 'To add', 'Over']}
                      rows={caps.map(c => ({
                        id: c.name,
                        cells: [
                          c.name,
                          c.cap ?? 'None',
                          c.held,
                          c.toImport,
                          c.over,
                        ],
                      }))}
                    />
                    <Text as="p">
                      Over a cap, nobody is removed: new requests wait.
                    </Text>
                  </Section>
                )}
                <Section title="To be given a seat">
                  {preview.members.length === 0 ? (
                    <Text as="p">Nobody is without a seat.</Text>
                  ) : (
                    <>
                      <PagedTable
                        label="To be given a seat"
                        columns={['Account', 'Group']}
                        rows={members.map(m => ({
                          id: `${m.groupId} ${m.email}`,
                          cells: [m.email, label(m.groupId)],
                        }))}
                      />
                      <TextAreaField
                        label="Accounts to leave out, one per line"
                        value={left}
                        onChange={setLeft}
                      />
                      {unmatched.length > 0 && (
                        <Text as="p">{`On nobody of the list: ${unmatched.join(
                          ', ',
                        )}.`}</Text>
                      )}
                      <Flex>
                        <Button
                          isDisabled={members.length === 0 || load.stale}
                          onPress={() =>
                            setAsking({
                              kind: 'adopt',
                              digest: preview.digest,
                              exclude,
                              seats: members.length,
                              passed,
                            })
                          }
                        >
                          {`Give ${plural(members.length, 'seat')}`}
                        </Button>
                      </Flex>
                    </>
                  )}
                </Section>
                {preview.leftOut.length > 0 && (
                  <Section title="Given no seat">
                    <Text as="p">
                      These keep their access in Google, people who left
                      included, and hold no seat: no cap and no inactivity count
                      them. "Seats and cost" shows the user accounts among them
                      as members without a seat.
                    </Text>
                    <PagedTable
                      label="Given no seat"
                      columns={['Account', 'Group', 'Why']}
                      rows={preview.leftOut.map(m => ({
                        id: `${m.groupId} ${m.email}`,
                        cells: [m.email, label(m.groupId), WHY[m.reason]],
                      }))}
                    />
                  </Section>
                )}
              </>
            )}
            {state.state !== 'running' && (
              <Flex>
                <Button
                  variant="secondary"
                  onPress={() => setAsking({ kind: 'undo' })}
                >
                  Undo the import
                </Button>
              </Flex>
            )}
            {asking?.kind === 'adopt' && (
              <ConfirmDialog
                title="Give these seats?"
                effect={`${plural(
                  asking.seats,
                  'seat',
                )} recorded in the plugin, counted from today.${
                  asking.passed
                    ? ` ${plural(
                        asking.passed,
                        'limit',
                      )} will be passed: new requests wait there.`
                    : ''
                } Nothing is changed in Google and nobody is e-mailed.`}
                confirm="Give the seats"
                onConfirm={() =>
                  api.adopt({
                    digest: asking.digest,
                    exclude: asking.exclude,
                  })
                }
                onDone={() => {
                  close();
                  load.reload();
                }}
                onRefused={load.reload}
                onClose={close}
              />
            )}
            {asking?.kind === 'undo' && (
              <ConfirmDialog
                title="Undo the import?"
                effect="Every imported seat is forgotten, but for those warned or with a request open. Nothing is changed in Google: these people keep their access but no longer count, so the waiting list may be served while they are still in the groups."
                confirm="Undo the import"
                onConfirm={async () => {
                  const { removed, kept } = await api.undoAdoption();
                  const who = kept.map(k => k.email).join(', ');
                  say(
                    `${plural(removed, 'imported seat')} forgotten.${
                      who ? ` Kept, warned or with a request open: ${who}.` : ''
                    }`,
                  );
                }}
                onDone={() => {
                  close();
                  load.reload();
                }}
                onRefused={load.reload}
                onClose={close}
              />
            )}
          </Flex>
        );
      }}
    </ReadState>
  );
}
