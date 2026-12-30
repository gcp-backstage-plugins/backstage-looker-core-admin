/**
 * *Administration*: seats and cost, the requests that wait, the members without a seat, drift and the audit log. Each part is offered only to
 * those whose permissions allow it.
 */
import { Flex } from '@backstage/ui';
import type { LookerContext } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useSearchParams } from 'react-router-dom';
import { AuditView } from './AuditView';
import { DriftView } from './DriftView';
import { MembersView } from './MembersView';
import { SeatsView } from './SeatsView';
import { NoAccess } from './states';
import { ViewLink } from './ViewLink';
import { WaitingView } from './WaitingView';

const SECTIONS = [
  {
    id: 'seats',
    label: 'Seats and cost',
    allowed: (p: LookerContext['permissions']) => p.report,
    View: SeatsView,
  },
  {
    id: 'requests',
    label: 'Waiting requests',
    allowed: (p: LookerContext['permissions']) => p.readAdmin && p.readRequests,
    View: WaitingView,
  },
  {
    id: 'members',
    label: 'Existing members',
    allowed: (p: LookerContext['permissions']) => p.manage,
    View: MembersView,
  },
  {
    id: 'drift',
    label: 'Drift',
    allowed: (p: LookerContext['permissions']) => p.readAdmin,
    View: DriftView,
  },
  {
    id: 'audit',
    label: 'Audit log',
    allowed: (p: LookerContext['permissions']) => p.readAdmin,
    View: AuditView,
  },
];

export function AdminPage(props: { context: LookerContext }) {
  const [params] = useSearchParams();
  const sections = SECTIONS.filter(s => s.allowed(props.context.permissions));
  const current =
    sections.find(s => s.id === params.get('section')) ?? sections[0];
  if (!current) return <NoAccess />;
  return (
    <Flex direction="column" gap="4">
      <nav aria-label="Administration pages">
        <Flex gap="2" style={{ flexWrap: 'wrap' }}>
          {sections.map(s => (
            <ViewLink
              key={s.id}
              search={`?view=admin&section=${s.id}`}
              current={s === current}
            >
              {s.label}
            </ViewLink>
          ))}
        </Flex>
      </nav>
      <current.View context={props.context} />
    </Flex>
  );
}
