/** The audit log, searched with the filters in the body of the call: an address is never put in a URL. */
import { useApi } from '@backstage/core-plugin-api';
import { Button, Flex, Text, TextField } from '@backstage/ui';
import { AuditLogTable } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { FormEvent, useCallback, useState } from 'react';
import { lookerApiRef, type AuditFilters } from '../api';
import { Scroll } from './DataTable';
import { plural } from './format';
import { Section } from './Section';
import { ReadState } from './states';
import { useLoad } from './useLoad';

export const AUDIT_PAGE_SIZE = 50;
const HEADING = 'looker-audit-entries';
const EMPTY = { actor: '', target: '', action: '', from: '', to: '' };
type Typed = typeof EMPTY;

/** What is filled in, the days as the first and last instant of each (UTC). */
export function filtersOf(typed: Typed): AuditFilters {
  const out: AuditFilters = {};
  if (typed.actor.trim()) out.actor = typed.actor.trim();
  if (typed.target.trim()) out.target = typed.target.trim();
  if (typed.action.trim()) out.action = typed.action.trim();
  if (typed.from) out.from = `${typed.from}T00:00:00.000Z`;
  if (typed.to) out.to = `${typed.to}T23:59:59.999Z`;
  return out;
}

const FIELDS: Array<[keyof Typed, string]> = [
  ['actor', 'Actor (e-mail or system:job)'],
  ['target', 'Account concerned (e-mail)'],
  ['action', 'Action (exact name)'],
  ['from', 'From (YYYY-MM-DD)'],
  ['to', 'To (YYYY-MM-DD)'],
];

export function AuditView() {
  const api = useApi(lookerApiRef);
  const [typed, setTyped] = useState(EMPTY);
  const [asked, setAsked] = useState<AuditFilters>({});
  const load = useLoad(
    useCallback(
      () => api.searchAudit({ limit: AUDIT_PAGE_SIZE, ...asked }),
      [api, asked],
    ),
  );
  const offset = asked.offset ?? 0;
  // The buttons of the pages go with the page they were on: the heading takes the focus they held.
  const goTo = (to: number) => {
    document.getElementById(HEADING)?.focus();
    setAsked({ ...asked, offset: to });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setAsked(filtersOf(typed));
  };
  return (
    <Flex direction="column" gap="3">
      <form onSubmit={submit} role="search" aria-label="Audit log">
        <Flex gap="3" align="end" style={{ flexWrap: 'wrap' }}>
          {FIELDS.map(([name, label]) => (
            <TextField
              key={name}
              label={label}
              value={typed[name]}
              onChange={value => setTyped({ ...typed, [name]: value })}
              style={{ flex: '1 1 14rem' }}
            />
          ))}
          <Button type="submit">Search</Button>
        </Flex>
      </form>
      <Section title="Entries" headingId={HEADING}>
        <ReadState what="The audit log" load={load}>
          {page => (
            <Flex direction="column" gap="2">
              <Text as="p" role="status">
                {plural(page.total, 'entry').replace('entrys', 'entries')}
                {page.total > 0 &&
                  `, showing ${offset + 1} to ${offset + page.items.length}`}
              </Text>
              <Scroll label="Audit entries">
                {/* The shared table names rows by their place: a new answer is a new table. */}
                <AuditLogTable
                  key={page.items.map(e => e.id).join()}
                  entries={page.items.map(e => ({
                    ...e,
                    occurredAt: new Date(e.occurredAt),
                  }))}
                  emptyTitle="Nothing matches"
                />
              </Scroll>
              <Flex gap="2">
                <Button
                  variant="secondary"
                  isDisabled={offset === 0}
                  onPress={() => goTo(Math.max(0, offset - AUDIT_PAGE_SIZE))}
                >
                  Newer
                </Button>
                <Button
                  variant="secondary"
                  isDisabled={offset + page.items.length >= page.total}
                  onPress={() => goTo(offset + AUDIT_PAGE_SIZE)}
                >
                  Older
                </Button>
              </Flex>
            </Flex>
          )}
        </ReadState>
      </Section>
    </Flex>
  );
}
