/** Seats against the caps, cost and the breakdown by team, with its exports. */
import { useApi } from '@backstage/core-plugin-api';
import { Button, Flex, Text } from '@backstage/ui';
import {
  CsvExportButton,
  EmptyState,
  KpiTile,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type {
  LookerContext,
  SummaryResponse,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useCallback } from 'react';
import { lookerApiRef } from '../api';
import { DataTable } from './DataTable';
import { plural } from './format';
import { Section } from './Section';
import { ReadState } from './states';
import { useLoad } from './useLoad';

type SeatRow = SummaryResponse['byDomain'][number];

/** An amount in the currency of the configured unit costs, which the plugin does not know. */
const cost = (value: number | null) => (value === null ? 'Not priced' : value);

function download(name: string, data: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function Breakdown(props: { title: string; name: string; rows: SeatRow[] }) {
  return (
    <Section title={props.title}>
      <DataTable
        label={props.title}
        columns={[
          props.name,
          'Seats',
          'Idle over 30 days',
          'Idle over 60 days',
          'Cost a month',
          'Cost a year',
        ]}
        rows={props.rows.map(r => ({
          id: r.key,
          cells: [
            r.key,
            r.seats,
            r.idleOver30,
            r.idleOver60,
            cost(r.monthlyCost),
            cost(r.annualCost),
          ],
        }))}
      />
    </Section>
  );
}

export function SeatsView(props: { context: LookerContext }) {
  const api = useApi(lookerApiRef);
  const load = useLoad(
    useCallback(async () => {
      const [summary, csv] = await Promise.all([
        api.getSummary(),
        api.exportUrl(),
      ]);
      return { summary, csv };
    }, [api]),
  );
  return (
    <ReadState what="Seats and cost" load={load}>
      {({ summary, csv }) => (
        <Flex direction="column" gap="4">
          <Text as="p">
            Idle days need the last activity, which is not read from Looker yet:
            they stay at 0. Costs use the unit costs of the configuration.
          </Text>
          <Flex gap="3" style={{ flexWrap: 'wrap' }}>
            <KpiTile
              label="Seats"
              value={summary.totals.seats}
              hint={`Cost a month: ${cost(summary.totals.monthlyCost)}`}
            />
            {summary.byTier.map(t => {
              const name =
                props.context.tiers.find(x => x.id === t.key)?.displayName ??
                t.key;
              return (
                <KpiTile
                  key={t.key}
                  label={`${name} seats`}
                  value={t.cap === null ? t.seats : `${t.seats} of ${t.cap}`}
                  hint={[
                    t.cap === null ? 'No cap' : null,
                    t.cap !== null && t.seats >= t.cap ? 'Full' : null,
                    `Cost a month: ${cost(t.monthlyCost)}`,
                    t.unpricedSeats > 0
                      ? `${plural(t.unpricedSeats, 'seat')} not priced`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                />
              );
            })}
          </Flex>
          {summary.totals.seats === 0 ? (
            <Section title="Breakdown">
              <EmptyState
                title="No seat yet"
                description="Seats appear here once requests are applied."
              />
            </Section>
          ) : (
            <>
              <Breakdown title="By team" name="Team" rows={summary.byDomain} />
              <Breakdown
                title="By cost centre"
                name="Cost centre"
                rows={summary.byCostCenter}
              />
            </>
          )}
          <Flex gap="3" style={{ flexWrap: 'wrap' }}>
            <CsvExportButton
              url={csv}
              filename="looker-seats.csv"
              label="Export the seats (CSV)"
            />
            <Button
              variant="secondary"
              onPress={() => download('looker-summary.json', summary)}
            >
              Export this summary (JSON)
            </Button>
          </Flex>
        </Flex>
      )}
    </ReadState>
  );
}
