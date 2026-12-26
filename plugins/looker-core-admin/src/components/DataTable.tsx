/** A table that scrolls sideways on a phone, reachable and named for the keyboard. */
import {
  Cell,
  Column,
  Row,
  TableBody,
  TableHeader,
  TableRoot,
} from '@backstage/ui';
import type { ReactNode } from 'react';

export function Scroll(props: { label: string; children: ReactNode }) {
  return (
    <div
      role="region"
      aria-label={props.label}
      // A scrolling area is reached with the keyboard to be scrolled with it.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      style={{ overflowX: 'auto' }}
    >
      {props.children}
    </div>
  );
}

export function DataTable(props: {
  label: string;
  columns: string[];
  rows: Array<{ id: string; cells: ReactNode[] }>;
}) {
  return (
    <Scroll label={`${props.label}, scrollable`}>
      <TableRoot aria-label={props.label} style={{ minWidth: 640 }}>
        <TableHeader>
          {props.columns.map((c, i) => (
            <Column key={c} id={c} isRowHeader={i === 0}>
              {c}
            </Column>
          ))}
        </TableHeader>
        <TableBody>
          {props.rows.map(r => (
            <Row key={r.id} id={r.id}>
              {r.cells.map((cell, i) => (
                <Cell key={props.columns[i]}>
                  <span style={{ overflowWrap: 'anywhere' }}>{cell}</span>
                </Cell>
              ))}
            </Row>
          ))}
        </TableBody>
      </TableRoot>
    </Scroll>
  );
}
