import { describe, expect, test } from 'bun:test';

import { createAccountStateMigration } from '#core/auth/accountStateMigration';
import type { MigrationDatabase } from '#core/database/migrations/types';
import { Schema, type SchemaBuilder } from '#core/database/schema/index';

import { createOutboxMigration } from '../../../src/core/events/outbox/migration';
import { createSchemaBuilder } from '../../helpers/schemaBuilder';

// PostgreSQL is the only database: the schema builder and the core migration factories take no
// driver argument, and a value in the wrong position fails before any SQL runs.

function recordingDatabase() {
	const statements: string[] = [];

	const db: MigrationDatabase = {
		async unsafe<T>(query: string): Promise<T[]> {
			statements.push(query);

			return [];
		},
	};

	return { db, statements };
}

function plan(schema: SchemaBuilder): void {
	schema.create('pins', (table) => {
		table.id();
		table.string('name', 40);
		table.boolean('active').default(true);
		table.foreignId('owner_id').nullable();
		table.index(['name']);
	});
	schema.table('pins', (table) => {
		table.text('note').nullable();
		table.dropColumn('active');
	});
	schema.drop('pins');
}

const PLAN_SQL = [
	'CREATE TABLE "pins" (\n  "id" SERIAL PRIMARY KEY,\n  "name" VARCHAR(40) NOT NULL,\n  "active" BOOLEAN NOT NULL DEFAULT TRUE,\n  "owner_id" BIGINT NULL\n)',
	'CREATE INDEX IF NOT EXISTS "idx_pins_name_index" ON "pins"("name")',
	'ALTER TABLE "pins"\nADD COLUMN IF NOT EXISTS "note" TEXT NULL',
	'ALTER TABLE "pins" DROP COLUMN IF EXISTS "active"',
	'DROP TABLE IF EXISTS "pins" CASCADE',
];

const ACCOUNT_STATE_SQL = [
	'ALTER TABLE "users"\nADD COLUMN IF NOT EXISTS "is_active" BOOLEAN NOT NULL DEFAULT TRUE',
	'ALTER TABLE "users"\nADD COLUMN IF NOT EXISTS "auth_version" INTEGER NOT NULL DEFAULT 0 CHECK (auth_version >= 0)',
	'ALTER TABLE "sessions"\nADD COLUMN IF NOT EXISTS "auth_version" INTEGER NOT NULL DEFAULT 0 CHECK (auth_version >= 0)',
];

describe('PostgreSQL without a driver argument', () => {
	test('Schema.run, Schema.builder and createSchemaBuilder compile the same SQL', async () => {
		const { db, statements } = recordingDatabase();

		await Schema.run(db, plan);
		expect(statements).toEqual(PLAN_SQL);

		const builder = Schema.builder();

		plan(builder);
		expect(builder.toSql()).toEqual(PLAN_SQL);

		const committed = recordingDatabase();

		const schema = createSchemaBuilder(committed.db);

		plan(schema);
		await schema.commit();
		expect(committed.statements).toEqual(PLAN_SQL);
	});

	test('the migration factories take their options second and produce the same SQL', async () => {
		const account = recordingDatabase();

		await createAccountStateMigration('0006_account_state', { sessions: true }).up(account.db);
		expect(account.statements).toEqual(ACCOUNT_STATE_SQL);

		const usersOnly = recordingDatabase();

		await createAccountStateMigration('0006_account_state').up(usersOnly.db);
		expect(usersOnly.statements).toEqual(ACCOUNT_STATE_SQL.slice(0, 2));
	});

	test('the outbox factory enables row-level security only when asked', async () => {
		const plain = recordingDatabase();

		await createOutboxMigration('0005_outbox').up(plain.db);

		const scoped = recordingDatabase();

		await createOutboxMigration('0005_outbox', { rls: true }).up(scoped.db);
		expect(plain.statements.some((statement) => statement.includes('ROW LEVEL SECURITY'))).toBe(
			false,
		);
		expect(scoped.statements.slice(0, plain.statements.length)).toEqual(plain.statements);
		expect(
			scoped.statements.filter((statement) => statement.includes('FORCE ROW LEVEL SECURITY')),
		).toHaveLength(2);
	});

	test('options that are not an object of known booleans are refused when declared', () => {
		// A string where the options go must not turn into "no options" and silently drop
		// `rls` or `sessions`.
		const invalid: readonly unknown[] = [
			'pgsql',
			'sqlite',
			null,
			1,
			true,
			[],
			{ rls: 'true' },
			{ sessions: 1 },
			{ unknown: true },
		];

		for (const options of invalid) {
			expect(() => createAccountStateMigration('0006_account_state', options as never)).toThrow(
				'createAccountStateMigration(name, options) takes an options object with boolean "sessions".',
			);
			expect(() => createOutboxMigration('0005_outbox', options as never)).toThrow(
				'createOutboxMigration(name, options) takes an options object with boolean "rls".',
			);
		}
	});

	test('an explicit undefined setting means the default', async () => {
		const account = recordingDatabase();

		await createAccountStateMigration('0006_account_state', { sessions: undefined }).up(account.db);
		expect(account.statements).toEqual(ACCOUNT_STATE_SQL.slice(0, 2));
	});

	test('Schema.run without a callback is refused before SQL runs', async () => {
		const { db, statements } = recordingDatabase();

		// A driver name before the plan is not a call form.
		for (const args of [[], ['pgsql'], ['pgsql', undefined], ['pgsql', plan]] as const) {
			await expect(Schema.run(db, ...(args as unknown as [never]))).rejects.toThrow(
				'Schema.run() needs a callback',
			);
		}

		expect(statements).toEqual([]);
	});
});
