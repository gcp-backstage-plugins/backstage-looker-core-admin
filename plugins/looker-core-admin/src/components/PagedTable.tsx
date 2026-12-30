/** A long list, all of it within reach: found by a few letters, turned page by page. */
import { Button, Flex, Text, TextField } from '@backstage/ui';
import { useState } from 'react';
import { DataTable } from './DataTable';

export const PAGE = 50;

export function PagedTable(props: {
  label: string;
  columns: string[];
  rows: Array<{ id: string; cells: string[] }>;
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const sought = search.trim().toLowerCase();
  const found = sought
    ? props.rows.filter(r =>
        r.cells.some(c => c.toLowerCase().includes(sought)),
      )
    : props.rows;
  const last = Math.max(0, Math.ceil(found.length / PAGE) - 1);
  const at = Math.min(page, last);
  const shown = found.slice(at * PAGE, (at + 1) * PAGE);
  return (
    <Flex direction="column" gap="3">
      {props.rows.length > PAGE && (
        <TextField
          label={`Search in: ${props.label}`}
          value={search}
          onChange={value => {
            setSearch(value);
            setPage(0);
          }}
        />
      )}
      <DataTable label={props.label} columns={props.columns} rows={shown} />
      {props.rows.length > PAGE && (
        <Flex gap="3" align="center" style={{ flexWrap: 'wrap' }}>
          <Button
            variant="secondary"
            aria-label={`Previous page: ${props.label}`}
            isDisabled={at === 0}
            onPress={() => setPage(at - 1)}
          >
            Previous
          </Button>
          <Button
            variant="secondary"
            aria-label={`Next page: ${props.label}`}
            isDisabled={at === last}
            onPress={() => setPage(at + 1)}
          >
            Next
          </Button>
          <div role="status">
            <Text>
              {found.length === 0
                ? 'Nothing found'
                : `${at * PAGE + 1} to ${at * PAGE + shown.length} of ${
                    found.length
                  }`}
            </Text>
          </div>
        </Flex>
      )}
    </Flex>
  );
}
