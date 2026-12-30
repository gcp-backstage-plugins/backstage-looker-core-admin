/** Seats against the caps, cost and the breakdown by team, with its exports. */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Button, Flex, Text } from '@backstage/ui';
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
import { cost, exported, idle, money, type SeatRow } from './figures';
import { plural } from './format';
import { Section } from './Section';
import { ReadState } from './states';
import { groupLabel } from './text';
import { useLoad } from './useLoad';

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

function Breakdown(props: {
  title: string;
  name: string;
  rows: SeatRow[];
  currency?: string;
  label?: (key: string) => string;
}) {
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
            props.label?.(r.key) ?? r.key,
            r.seats,
            idle(r, 'idleOver30'),
            idle(r, 'idleOver60'),
            cost(r.monthlyCost, r.unpricedSeats, props.currency),
            cost(r.annualCost, r.unpricedSeats, props.currency),
          ],
        }))}
      />
    </Section>
  );
}

/** What the idle figures stand on. */
function freshness(totals: SeatRow): string {
  const notRead = totals.activityNotRead ?? 0;
  const old = totals.activityOld ?? 0;
  const said = [
    notRead > 0 ? `Activity not read for ${plural(notRead, 'seat')}.` : null,
    old > 0
      ? `Activity old for ${plural(old, 'seat')}${
          totals.oldestReadAt
            ? `, last read on ${totals.oldestReadAt.slice(0, 10)}`
            : ''
        }.`
      : null,
  ]
    .filter(Boolean)
    .join(' ');
  return said || 'Idle days come from the last scheduled read.';
}

function unseatedHint(
  unseated: NonNullable<SummaryResponse['unseatedMembers']>,
  currency?: string,
): string {
  return [
    unseated.count > 0
      ? `Cost a month: ${cost(unseated.monthlyCost, 0, currency)}`
      : null,
    unseated.unpriced > 0 ? `${unseated.unpriced} not priced` : null,
    unseated.readAt ? `Read on ${unseated.readAt.slice(0, 10)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function SeatsView(props: { context: LookerContext }) {
  const api = useApi(lookerApiRef);
  const { currency } = props.context;
  const load = useLoad(
    useCallback(async () => {
      const [summary, csv, groups] = await Promise.all([
        api.getSummary(),
        api.exportUrl(),
        api.listGroups(),
      ]);
      return { summary, csv, groups };
    }, [api]),
  );
  return (
    <ReadState what="Seats and cost" load={load}>
      {({ summary, csv, groups }) => (
        <Flex direction="column" gap="4">
          <Text as="p">
            {freshness(summary.totals)} Costs use the unit costs of the
            configuration.
          </Text>
          {!!summary.overCap?.length && (
            <Alert
              status="warning"
              icon
              title={`A limit is below the seats held, so the waiting list behind it does not move and no idle seat is taken back for it: ${summary.overCap
                .map(
                  c =>
                    `${
                      c.scope === 'group'
                        ? groupLabel(c.id, groups, props.context)
                        : `all ${
                            props.context.tiers.find(t => t.id === c.id)
                              ?.displayName ?? c.id
                          } seats`
                    } (${plural(c.held, 'seat')} held, limit ${c.cap})`,
                )
                .join('; ')}.`}
            />
          )}
          <Flex gap="3" style={{ flexWrap: 'wrap' }}>
            <KpiTile
              label="Seats"
              value={summary.totals.seats}
              hint={`Cost a month: ${cost(
                summary.totals.monthlyCost,
                summary.totals.unpricedSeats,
                currency,
              )}`}
            />
            {summary.unseatedMembers && (
              <KpiTile
                label="Members without a seat"
                value={
                  summary.unseatedMembers.count === 0 &&
                  !summary.unseatedMembers.readAt
                    ? 'None recorded'
                    : summary.unseatedMembers.count
                }
                hint={unseatedHint(summary.unseatedMembers, currency)}
              />
            )}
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
                    t.seats > 0
                      ? `Cost a month: ${money(t.monthlyCost, currency)}`
                      : null,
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
              <Breakdown
                title="By team"
                name="Team"
                rows={summary.byDomain}
                currency={currency}
              />
              <Breakdown
                title="By cost centre"
                name="Cost centre"
                rows={summary.byCostCenter}
                currency={currency}
              />
              {summary.byEnvironment && (
                <Breakdown
                  title="By environment"
                  name="Environment"
                  rows={summary.byEnvironment}
                  currency={currency}
                  label={id =>
                    props.context.environments.find(e => e.id === id)?.name ??
                    id
                  }
                />
              )}
            </>
          )}
          <Text as="p">
            An unused seat is taken back only while a seat cap keeps a request
            waiting. For a seat warned for that, the CSV export gives the first
            day it may be removed.
          </Text>
          <Flex gap="3" style={{ flexWrap: 'wrap' }}>
            <CsvExportButton
              url={csv}
              filename="looker-seats.csv"
              label="Export the seats (CSV)"
            />
            <Button
              variant="secondary"
              onPress={() =>
                download('looker-summary.json', exported(summary, currency))
              }
            >
              Export this summary (JSON)
            </Button>
          </Flex>
        </Flex>
      )}
    </ReadState>
  );
}
