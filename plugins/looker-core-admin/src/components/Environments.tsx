import { Card, CardBody, Flex, Link, Text } from '@backstage/ui';
import type { LookerContext } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';

export function Environments(props: { context: LookerContext }) {
  return (
    <section aria-labelledby="looker-environments">
      <Flex direction="column" gap="2">
        <Text as="h2" variant="title-x-small" id="looker-environments">
          Environments
        </Text>
        <Flex gap="3" style={{ flexWrap: 'wrap' }}>
          {props.context.environments.map(env => (
            <Card key={env.id} style={{ width: 'auto', minWidth: 220 }}>
              <CardBody>
                <Text as="h3" weight="bold">
                  {env.name}
                </Text>
                {env.shadowMode && <Text as="p">Shadow mode</Text>}
                <Link
                  href={env.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open Looker (${env.name})`}
                >
                  Open Looker
                </Link>
              </CardBody>
            </Card>
          ))}
        </Flex>
      </Flex>
    </section>
  );
}
