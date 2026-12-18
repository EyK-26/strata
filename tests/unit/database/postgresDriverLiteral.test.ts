import { describe, expect, test } from 'bun:test';

import { createAccountStateMigration } from '@getstrata/core/auth/accountStateMigration';
import { createFieldEncryptionRotationMigration } from '@getstrata/core/crypto/fieldEncryptionRotation';
import type { MigrationDatabase } from '@getstrata/core/database/migrations/types';
import { createSchemaBuilder, Schema, type SchemaBuilder } from '@getstrata/core/database/schema';
import { createOutboxMigration } from '@getstrata/core/events/outbox';

// PostgreSQL is the only database. Migration files and generated app code written by earlier
// releases still pass the literal 'pgsql'; they must keep loading and produce the same SQL.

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

const ROTATION_SQL = [
	'CREATE TABLE "strata_encryption_rotation" (\n  "run_id" VARCHAR(64) PRIMARY KEY,\n  "tenant_id" BIGINT NULL,\n  "definition_hash" VARCHAR(64) NOT NULL,\n  "probe" TEXT NOT NULL,\n  "lookup_probe" VARCHAR(64) NOT NULL,\n  "cursor_id" TEXT NULL,\n  "claim_token" VARCHAR(36) NOT NULL,\n  "completed" BOOLEAN NOT NULL DEFAULT FALSE\n)',
];

describe("the legacy 'pgsql' driver literal", () => {
	test('Schema.run, Schema.builder and createSchemaBuilder accept it', async () => {
		const { db, statements } = recordingDatabase();

		await Schema.run(db, 'pgsql', plan);
		expect(statements).toEqual(PLAN_SQL);

		const builder = Schema.builder('pgsql');

		plan(builder);
		expect(builder.toSql()).toEqual(PLAN_SQL);

		const committed = recordingDatabase();

		const schema = createSchemaBuilder(committed.db, 'pgsql');

		plan(schema);
		await schema.commit();
		expect(committed.statements).toEqual(PLAN_SQL);
	});

	test('the account-state, encryption-rotation and outbox migration factories accept it', async () => {
		const account = recordingDatabase();

		await createAccountStateMigration('0006_account_state', 'pgsql', { sessions: true }).up(
			account.db,
		);
		expect(account.statements).toEqual(ACCOUNT_STATE_SQL);

		const rotation = recordingDatabase();

		await createFieldEncryptionRotationMigration('0014_encryption_rotation', 'pgsql').up(
			rotation.db,
		);
		expect(rotation.statements).toEqual(ROTATION_SQL);

		expect(createOutboxMigration('0005_outbox', 'pgsql', { rls: false }).name).toBe('0005_outbox');
	});

	test('any other driver is rejected before SQL runs', async () => {
		for (const driver of ['sqlite', 'mysql', 'PGSQL', '', undefined, null, 1]) {
			const { db, statements } = recordingDatabase();

			await expect(Schema.run(db, driver as never, plan)).rejects.toThrow(
				'Unsupported database driver',
			);
			expect(() => createAccountStateMigration('0006_account_state', driver as never, {})).toThrow(
				'Unsupported database driver',
			);
			expect(() =>
				createFieldEncryptionRotationMigration('0014_encryption_rotation', driver as never, {}),
			).toThrow('Unsupported database driver');
			expect(() => createOutboxMigration('0005_outbox', driver as never)).toThrow(
				'Unsupported database driver',
			);
			expect(statements).toEqual([]);
		}

		for (const driver of ['sqlite', 'PGSQL', null]) {
			expect(() => Schema.builder(driver as never)).toThrow('Unsupported database driver');
			expect(() => createSchemaBuilder(recordingDatabase().db, driver as never)).toThrow(
				'Unsupported database driver',
			);
		}
	});
});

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

		const rotation = recordingDatabase();

		await createFieldEncryptionRotationMigration('0014_encryption_rotation').up(rotation.db);
		expect(rotation.statements).toEqual(ROTATION_SQL);

		const scoped = recordingDatabase();

		await createFieldEncryptionRotationMigration('0014_encryption_rotation', { rls: true }).up(
			scoped.db,
		);
		expect(scoped.statements.slice(0, 1)).toEqual(ROTATION_SQL);
		expect(scoped.statements).toHaveLength(2);
	});

	test('options given both second and third are refused', () => {
		expect(() =>
			createAccountStateMigration('0006_account_state', { sessions: true } as never, {}),
		).toThrow('Pass migration options once, as the second argument.');
	});

	test('Schema.run without a callback is refused before SQL runs', async () => {
		const { db, statements } = recordingDatabase();

		for (const args of [[], ['pgsql'], ['pgsql', undefined]] as const) {
			await expect(Schema.run(db, ...(args as unknown as [never]))).rejects.toThrow(
				'Schema.run() needs a callback',
			);
		}

		expect(statements).toEqual([]);
	});
});
