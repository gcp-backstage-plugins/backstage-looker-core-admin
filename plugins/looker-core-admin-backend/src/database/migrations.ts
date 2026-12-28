import type { Knex } from 'knex';
import {
  ensureAuditLogTable,
  ensureTelemetryTable,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';

/**
 * Tables of the plugin, prefixed `looker_` (ADR 0003: suite audit and telemetry tables, plus the spec §5.1 tables).
 *
 * @public
 */
export const LOOKER_TABLES = {
  groups: 'looker_managed_groups',
  requests: 'looker_access_requests',
  memberships: 'looker_memberships',
  drift: 'looker_drift_findings',
  audit: 'looker_audit_log',
  jobRuns: 'looker_job_runs',
  sightings: 'looker_group_sightings',
  outbox: 'looker_notification_outbox',
  telemetry: 'looker_call_telemetry',
} as const;

const MIGRATIONS_TABLE = 'looker_knex_migrations';
const T = LOOKER_TABLES;
/** Statuses that hold a seat (spec §5.1 `memberships.status`). */
export const SEAT_STATUSES = ['active', 'idle_warned'] as const;

interface Migration {
  name: string;
  up(knex: Knex): Promise<void>;
  down(knex: Knex): Promise<void>;
}

const migrations: Migration[] = [
  {
    name: '20261206000000_initial',
    async up(knex) {
      await knex.schema.createTable(T.groups, t => {
        t.string('id', 400).primary();
        t.string('env', 64).notNullable();
        t.string('domain', 200).notNullable();
        t.string('cost_center', 200);
        t.string('catalog_entity_ref', 400);
        t.string('role_tier', 64).notNullable();
        t.string('group_email', 320).notNullable();
        t.string('cloud_identity_id', 200);
        t.string('manager_email', 320);
        t.boolean('pre_approved').notNullable().defaultTo(false);
        t.integer('seat_cap');
        t.boolean('active').notNullable().defaultTo(true);
        t.index(['env', 'domain']);
      });
      await knex.schema.createTable(T.requests, t => {
        t.uuid('id').primary();
        t.string('request_type', 16).notNullable();
        t.string('requester_email', 320).notNullable();
        t.string('target_email', 320).notNullable();
        t.string('replaced_email', 320);
        t.string('group_id', 400)
          .notNullable()
          .references('id')
          .inTable(T.groups);
        t.text('justification');
        t.string('ticket_ref', 200);
        t.string('status', 32).notNullable();
        t.string('approver_email', 320);
        t.text('decision_reason');
        t.integer('queue_position');
        t.timestamp('created_at', { useTz: true }).notNullable();
        t.timestamp('decided_at', { useTz: true });
        t.timestamp('provisioned_at', { useTz: true });
        t.index(['status', 'created_at']);
        t.index(['target_email']);
        t.index(['requester_email']);
      });
      await knex.schema.createTable(T.memberships, t => {
        t.uuid('id').primary();
        t.string('user_email', 320).notNullable();
        t.string('group_id', 400)
          .notNullable()
          .references('id')
          .inTable(T.groups);
        t.uuid('request_id');
        t.string('looker_user_id', 64);
        t.jsonb('looker_roles_json');
        t.string('effective_tier', 32);
        t.string('source', 16).notNullable();
        t.timestamp('provisioned_at', { useTz: true }).notNullable();
        t.timestamp('last_login_at', { useTz: true });
        t.timestamp('last_query_at', { useTz: true });
        t.integer('queries_30d');
        t.integer('idle_days');
        // Configurable notice schedule (ADR 0003): first and final warning, whatever their day counts.
        t.timestamp('warn1_sent_at', { useTz: true });
        t.timestamp('warn2_sent_at', { useTz: true });
        t.string('status', 16).notNullable();
        t.index(['group_id', 'status']);
      });
      // One seat per user and group: a second concurrent provisioning fails instead of double-counting.
      // DDL takes no bind parameters; the statuses are this module's own constants.
      await knex.raw(
        `CREATE UNIQUE INDEX looker_memberships_one_seat ON ?? (group_id, user_email) WHERE status IN (${SEAT_STATUSES.map(
          s => `'${s}'`,
        ).join(', ')})`,
        [T.memberships],
      );
      await knex.schema.createTable(T.drift, t => {
        t.bigIncrements('id').primary();
        t.string('finding_key', 800).notNullable();
        t.string('env', 64).notNullable();
        t.string('finding_type', 64).notNullable();
        t.string('subject_email', 320).notNullable();
        t.jsonb('details_json');
        t.timestamp('first_seen_at', { useTz: true }).notNullable();
        t.timestamp('last_seen_at', { useTz: true }).notNullable();
        t.timestamp('resolved_at', { useTz: true });
        t.index(['env', 'resolved_at']);
      });
      await knex.raw(
        'CREATE UNIQUE INDEX looker_drift_one_open ON ?? (finding_key) WHERE resolved_at IS NULL',
        [T.drift],
      );
      await knex.schema.createTable(T.jobRuns, t => {
        t.uuid('id').primary();
        t.string('job', 64).notNullable();
        t.string('trigger', 16).notNullable();
        t.string('actor', 320);
        t.timestamp('started_at', { useTz: true }).notNullable();
        t.timestamp('finished_at', { useTz: true });
        t.string('outcome', 16).notNullable();
        t.jsonb('summary_json');
        t.index(['job', 'started_at']);
      });
      // Suite tables, created by gcp-core so their shape stays the suite's (SUITE.md §5 Audit, Telemetry).
      await ensureAuditLogTable(knex, T.audit);
      await knex.schema.alterTable(T.audit, t => {
        t.string('group_id', 400);
        t.index(['group_id']);
      });
      await ensureTelemetryTable(knex, T.telemetry);
    },
    async down(knex) {
      for (const table of [
        T.telemetry,
        T.audit,
        T.jobRuns,
        T.drift,
        T.memberships,
        T.requests,
        T.groups,
      ]) {
        await knex.schema.dropTableIfExists(table);
      }
    },
  },
  {
    // Queue entry time (operator decision of 2026-12-06, #38): the waitlist order key. Additive and nullable; rows
    // queued before it get their creation time, the order they had until then.
    name: '20261207000000_request_queued_at',
    async up(knex) {
      await knex.schema.alterTable(T.requests, t => {
        t.timestamp('queued_at', { useTz: true });
      });
      await knex(T.requests)
        .where({ status: 'queued' })
        .whereNull('queued_at')
        .update({ queued_at: knex.ref('created_at') });
    },
    async down(knex) {
      await knex.schema.alterTable(T.requests, t => {
        t.dropColumn('queued_at');
      });
    },
  },
  {
    // Last time the directory confirmed the account of an approved request (#39). Additive and nullable: an instance
    // of the previous version ignores it.
    name: '20261225000000_request_confirmed_at',
    async up(knex) {
      await knex.schema.alterTable(T.requests, t => {
        t.timestamp('confirmed_at', { useTz: true });
      });
    },
    async down(knex) {
      await knex.schema.alterTable(T.requests, t => {
        t.dropColumn('confirmed_at');
      });
    },
  },
  {
    // Taking back an add that may have landed (#40): when the plugin first tried it, and, on the removal that takes
    // it back, the request it undoes. Additive and nullable.
    name: '20261225000001_request_add_attempted',
    async up(knex) {
      await knex.schema.alterTable(T.requests, t => {
        t.timestamp('add_attempted_at', { useTz: true });
        t.uuid('undoes');
      });
    },
    async down(knex) {
      await knex.schema.alterTable(T.requests, t => {
        t.dropColumn('add_attempted_at');
        t.dropColumn('undoes');
      });
    },
  },
  {
    // Whether the account was in the group before the plugin first tried to add it (#85). Additive and nullable:
    // without a value, the membership is never taken back.
    name: '20261225000002_request_was_member',
    async up(knex) {
      await knex.schema.alterTable(T.requests, t => {
        t.boolean('was_member');
      });
    },
    async down(knex) {
      await knex.schema.alterTable(T.requests, t => {
        t.dropColumn('was_member');
      });
    },
  },
  {
    // What the sync job reads (#20): when a seat's activity was last read (absent: not read, never "no activity"),
    // and when a group member was first seen. Additive.
    name: '20261226000000_sync_reads',
    async up(knex) {
      await knex.schema.alterTable(T.memberships, t => {
        t.timestamp('activity_read_at', { useTz: true });
      });
      await knex.schema.createTable(T.sightings, t => {
        t.string('group_id', 400).notNullable();
        t.string('user_email', 320).notNullable();
        t.timestamp('first_seen_at', { useTz: true }).notNullable();
        t.timestamp('last_seen_at', { useTz: true }).notNullable();
        t.primary(['group_id', 'user_email']);
      });
    },
    async down(knex) {
      await knex.schema.dropTableIfExists(T.sightings);
      await knex.schema.alterTable(T.memberships, t => {
        t.dropColumn('activity_read_at');
      });
    },
  },
  {
    // Messages to send (#17), written in the transaction of the change they tell. Additive.
    name: '20261226000001_notification_outbox',
    async up(knex) {
      await knex.schema.createTable(T.outbox, t => {
        t.bigIncrements('id').primary();
        t.string('event', 32).notNullable();
        t.uuid('request_id').notNullable();
        t.string('recipient', 320).notNullable();
        t.jsonb('vars_json').notNullable();
        t.timestamp('created_at', { useTz: true }).notNullable();
        t.timestamp('next_attempt_at', { useTz: true }).notNullable();
        t.integer('attempts').notNullable().defaultTo(0);
        t.timestamp('done_at', { useTz: true });
        t.string('outcome', 16);
        // One message per event, request and person.
        t.unique(['event', 'request_id', 'recipient']);
        t.index(['done_at', 'next_attempt_at']);
      });
      // Why a removal was filed: who is told of it depends on this, not on who writes it.
      await knex.schema.alterTable(T.requests, t => {
        t.string('removal_cause', 16);
      });
    },
    async down(knex) {
      await knex.schema.dropTableIfExists(T.outbox);
      await knex.schema.alterTable(T.requests, t => {
        t.dropColumn('removal_cause');
      });
    },
  },
  {
    // What an inactivity warning promised (#21): the date told, the idleness it is about, the delays. Additive.
    name: '20261226000002_inactivity_promise',
    async up(knex) {
      await knex.schema.alterTable(T.memberships, t => {
        t.jsonb('warning_json');
      });
    },
    async down(knex) {
      await knex.schema.alterTable(T.memberships, t => {
        t.dropColumn('warning_json');
      });
    },
  },
];

const source: Knex.MigrationSource<Migration> = {
  getMigrations: async () => migrations,
  getMigrationName: m => m.name,
  getMigration: async m => ({ up: m.up, down: m.down }),
};

const config: Knex.MigratorConfig = {
  migrationSource: source,
  tableName: MIGRATIONS_TABLE,
};

/** Applies the pending migrations; returns the names applied (empty when up to date). @public */
export async function migrateLatest(knex: Knex): Promise<string[]> {
  const [, applied] = await knex.migrate.latest(config);
  return applied as string[];
}

/** Applies the next pending migration only (tests of a migration on older data). @internal */
export async function migrateUp(knex: Knex): Promise<void> {
  await knex.migrate.up(config);
}

/** Rolls every migration back (tests only). @internal */
export async function migrateDown(knex: Knex): Promise<void> {
  await knex.migrate.rollback(config, true);
}
