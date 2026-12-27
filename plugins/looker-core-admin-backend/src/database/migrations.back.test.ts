/** "To go back" (HOW_TO_INTEGRATE.md): the statements an operator runs, on a database with rows. */
import { TestDatabases } from '@backstage/backend-test-utils';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LookerStore } from './LookerStore';
import { LOOKER_TABLES, migrateLatest } from './migrations';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });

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
    const playbook = readFileSync(
      resolve(__dirname, '../../../../HOW_TO_INTEGRATE.md'),
      'utf8',
    );
    const sql = /<!-- go-back-sync-reads -->\s*```sql\n([\s\S]*?)```/.exec(
      playbook,
    )![1];
    for (const statement of sql.split(';').filter(s => s.trim())) {
      await knex.raw(statement);
    }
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
