/** Access that bypasses the managed groups, as the sync found it. */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Flex } from '@backstage/ui';
import { EmptyState } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type { LookerContext } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useCallback } from 'react';
import { lookerApiRef } from '../api';
import { DataTable } from './DataTable';
import { day } from './format';
import { Section } from './Section';
import { ReadState } from './states';
import { useLoad } from './useLoad';

const FINDINGS: Record<string, string> = {
  unmanaged_looker_user: 'Paid Looker user in no managed group',
  direct_iam_binding: 'Direct IAM binding',
  orphaned_group_member: 'Group member who never signed in',
  unseated_group_member: 'Group member without a seat',
  tier_mismatch: 'Higher tier than the groups give',
};

export function DriftView(props: { context: LookerContext }) {
  const api = useApi(lookerApiRef);
  const load = useLoad(useCallback(() => api.listDrift(), [api]));
  return (
    <Flex direction="column" gap="3">
      <Alert
        status="info"
        icon
        title="Not automatic yet: nothing reads Looker to find drift. An empty list does not mean there is none."
      />
      <Section title="Findings">
        <ReadState what="Drift" load={load}>
          {items =>
            items.length === 0 ? (
              <EmptyState title="No finding recorded" />
            ) : (
              <DataTable
                label="Drift findings"
                columns={['Account', 'Finding', 'Environment', 'First seen']}
                rows={items.map(f => ({
                  id: String(f.id),
                  cells: [
                    f.subjectEmail,
                    FINDINGS[f.type] ?? f.type,
                    props.context.environments.find(e => e.id === f.env)
                      ?.name ?? f.env,
                    day(f.firstSeenAt),
                  ],
                }))}
              />
            )
          }
        </ReadState>
      </Section>
    </Flex>
  );
}
