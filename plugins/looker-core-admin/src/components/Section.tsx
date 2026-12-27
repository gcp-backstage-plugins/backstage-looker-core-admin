import { Card, CardBody, Flex, Text } from '@backstage/ui';
import { ReactNode, useId } from 'react';

/** A titled part of a view, named for screen readers by its heading. */
export function Section(props: {
  title: string;
  /** Of the heading, to send the focus to it. */
  headingId?: string;
  children: ReactNode;
}) {
  const own = useId();
  const id = props.headingId ?? own;
  return (
    <section aria-labelledby={id}>
      <Flex direction="column" gap="2">
        <Text as="h2" variant="title-x-small" id={id} tabIndex={-1}>
          {props.title}
        </Text>
        {props.children}
      </Flex>
    </section>
  );
}

/** One entry of a list, as a card that holds on a phone: a title, facts, actions. */
export function Entry(props: {
  title: string;
  facts: Array<[string, ReactNode]>;
  children?: ReactNode;
}) {
  return (
    <li>
      <Card>
        <CardBody>
          <Flex direction="column" gap="2">
            <Text as="h3" weight="bold" style={{ overflowWrap: 'anywhere' }}>
              {props.title}
            </Text>
            <dl style={{ margin: 0 }}>
              {props.facts.map(([name, value]) => (
                <Flex key={name} gap="2" style={{ flexWrap: 'wrap' }}>
                  <dt>
                    <Text>{name}:</Text>
                  </dt>
                  <dd style={{ margin: 0, overflowWrap: 'anywhere' }}>
                    {value}
                  </dd>
                </Flex>
              ))}
            </dl>
            {props.children && (
              <Flex gap="2" style={{ flexWrap: 'wrap' }}>
                {props.children}
              </Flex>
            )}
          </Flex>
        </CardBody>
      </Card>
    </li>
  );
}

export function EntryList(props: { children: ReactNode }) {
  return (
    <ul
      style={{
        listStyle: 'none',
        margin: 0,
        padding: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      {props.children}
    </ul>
  );
}
