/** "To go back" (HOW_TO_INTEGRATE.md): the statements an operator runs, on a database with rows. */
import { TestDatabases } from '@backstage/backend-test-utils';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Knex } from 'knex';
import { LookerStore } from './LookerStore';
import { LOOKER_TABLES, migrateLatest } from './migrations';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

async function runPlaybook(knex: Knex, block: string) {
  const playbook = readFileSync(
    resolve(__dirname, '../../../../HOW_TO_INTEGRATE.md'),
    'utf8',
  );
  // The fenced `sql` block that follows the marker `<!-- block -->`.
  const marker = playbook.indexOf(`<!-- ${block} -->`);
  expect(marker).toBeGreaterThan(-1);
  const sql = playbook.slice(marker).split('```sql\n')[1].split('```')[0];
  for (const statement of sql.split(';').filter(x => x.trim())) {
    await knex.raw(statement);
  }
}

describe.each(databases.eachSupportedId())('going back on %p', databaseId => {
  it('undoes the sync reads with the SQL of the playbook, and upgrades again', async () => {
    const knex = await databases.init(databaseId);
    await migrateLatest(knex);
    const store = new LookerStore(knex);
    await store.syncManagedGroups([
      {
        id: 'env-a:g@example.com',
        env: 'env-a',
        domain: 'd',
        roleTier: 'viewer',
        groupEmail: 'g@example.com',
        preApproved: true,
        active: true,
      },
    ]);
    await store.recordSightings(
      'env-a:g@example.com',
      ['a@example.com'],
      new Date().toISOString(),
    );
    await runPlaybook(knex, 'go-back-notification-outbox');
    await runPlaybook(knex, 'go-back-sync-reads');
    expect(await knex.schema.hasTable(LOOKER_TABLES.sightings)).toBe(false);
    expect(
      await knex.schema.hasColumn(
        LOOKER_TABLES.memberships,
        'activity_read_at',
      ),
    ).toBe(false);
    await migrateLatest(knex);
    expect(await knex.schema.hasTable(LOOKER_TABLES.sightings)).toBe(true);
  });

  it('undoes the e-mails with the SQL of the playbook, and upgrades again', async () => {
    const knex = await databases.init(databaseId);
    await migrateLatest(knex);
    await new LookerStore(knex).enqueueNotice({
      event: 'requestApproved',
      requestId: '00000000-0000-4000-8000-000000000000',
      recipient: 'a@example.com',
      vars: {},
      at: new Date().toISOString(),
    });
    await runPlaybook(knex, 'go-back-notification-outbox');
    expect(await knex.schema.hasTable(LOOKER_TABLES.outbox)).toBe(false);
    expect(
      await knex.schema.hasColumn(LOOKER_TABLES.requests, 'removal_cause'),
    ).toBe(false);
    expect(await migrateLatest(knex)).toEqual([
      '20261226000001_notification_outbox',
    ]);
  });

  it('undoes the inactivity promises with the SQL of the playbook, and upgrades again', async () => {
    const knex = await databases.init(databaseId);
    await migrateLatest(knex);
    const sql = /<!-- go-back-inactivity -->\s*```sql\n([\s\S]*?)```/.exec(
      readFileSync(
        resolve(__dirname, '../../../../HOW_TO_INTEGRATE.md'),
        'utf8',
      ),
    )![1];
    for (const statement of sql.split(';').filter(s => s.trim())) {
      await knex.raw(statement);
    }
    const column = () =>
      knex.schema.hasColumn(LOOKER_TABLES.memberships, 'warning_json');
    expect(await column()).toBe(false);
    await migrateLatest(knex);
    expect(await column()).toBe(true);
  });
});
