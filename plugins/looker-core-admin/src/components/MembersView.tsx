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
import { useCallback, useState } from 'react';
import { lookerApiRef } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { DataTable } from './DataTable';
import { plural } from './format';
import { Section } from './Section';
import { ReadState } from './states';
import { groupLabel } from './text';
import { useLoad } from './useLoad';
import { useNotice } from './useNotice';

/** Lines of a table drawn: the others are counted. */
const SHOWN = 200;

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

const more = (n: number) =>
  n > SHOWN ? <Text as="p">{`And ${n - SHOWN} more.`}</Text> : null;

export function MembersView(props: { context: LookerContext }) {
  const api = useApi(lookerApiRef);
  const load = useLoad(
    useCallback(async () => {
      const [preview, groups] = await Promise.all([
        api.previewAdoption(),
        api.listGroups(),
      ]);
      return { preview, groups };
    }, [api]),
  );
  const [left, setLeft] = useState('');
  const [asking, setAsking] = useState<'adopt' | 'undo'>();
  const { notice, say } = useNotice();
  const exclude = left
    .split(/[\s,;]+/)
    .map(a => a.trim().toLowerCase())
    .filter(Boolean);

  return (
    <ReadState what="The members without a seat" load={load}>
      {({ preview, groups }) => {
        const label = (id: string) => groupLabel(id, groups, props.context);
        const members = preview.members.filter(m => !exclude.includes(m.email));
        const close = () => setAsking(undefined);
        const figures = preview.groups.filter(
          g => g.toImport > 0 || g.over > 0,
        );
        return (
          <Flex direction="column" gap="4">
            <Text as="p">
              People who were in the groups before the plugin have no seat: no
              cap, cost or inactivity counts them. Giving them one changes
              nothing in Google and e-mails nobody.
            </Text>
            <Flex gap="3" style={{ flexWrap: 'wrap' }}>
              <KpiTile label="Without a seat" value={preview.members.length} />
              <KpiTile label="Left out" value={preview.leftOut.length} />
              <KpiTile label="Already seated" value={preview.alreadySeated} />
            </Flex>
            {notice}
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
            {figures.length > 0 && (
              <Section title="Against the caps">
                <DataTable
                  label="Against the caps"
                  columns={['Group', 'Cap', 'Seats now', 'To add', 'Over']}
                  rows={figures.map(g => ({
                    id: g.id,
                    cells: [
                      label(g.id),
                      g.cap ?? 'None',
                      g.held,
                      g.toImport,
                      g.over,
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
                  <DataTable
                    label="To be given a seat"
                    columns={['Account', 'Group']}
                    rows={members.slice(0, SHOWN).map(m => ({
                      id: `${m.groupId} ${m.email}`,
                      cells: [m.email, label(m.groupId)],
                    }))}
                  />
                  {more(members.length)}
                  <TextAreaField
                    label="Accounts to leave out, one per line"
                    value={left}
                    onChange={setLeft}
                  />
                  <Flex>
                    <Button
                      isDisabled={members.length === 0 || load.stale}
                      onPress={() => setAsking('adopt')}
                    >
                      {`Give ${plural(members.length, 'seat')}`}
                    </Button>
                  </Flex>
                </>
              )}
            </Section>
            {preview.leftOut.length > 0 && (
              <Section title="Given no seat">
                <DataTable
                  label="Given no seat"
                  columns={['Account', 'Group', 'Why']}
                  rows={preview.leftOut.slice(0, SHOWN).map(m => ({
                    id: `${m.groupId} ${m.email}`,
                    cells: [m.email, label(m.groupId), WHY[m.reason]],
                  }))}
                />
                {more(preview.leftOut.length)}
              </Section>
            )}
            <Flex>
              <Button variant="secondary" onPress={() => setAsking('undo')}>
                Undo the import
              </Button>
            </Flex>
            {asking === 'adopt' && (
              <ConfirmDialog
                title="Give these seats?"
                effect={`${plural(
                  members.length,
                  'seat',
                )} recorded in the plugin, counted from today. Nothing is changed in Google and nobody is e-mailed.`}
                confirm="Give the seats"
                onConfirm={async () => {
                  const { imported } = await api.adopt({
                    digest: preview.digest,
                    exclude,
                  });
                  say(`${plural(imported, 'seat')} recorded.`);
                }}
                onDone={() => {
                  close();
                  load.reload();
                }}
                onRefused={load.reload}
                onClose={close}
              />
            )}
            {asking === 'undo' && (
              <ConfirmDialog
                title="Undo the import?"
                effect="Every imported seat is forgotten, but for those warned or with a request open. Nothing is changed in Google."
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
