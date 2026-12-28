import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Framework migrations roll back while their tables are empty and refuse once they hold rows. */
import { SQL } from 'bun';

import { composeMigrationCommands } from '#bootstrap/migrationCommands';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '#core/database/bindings';
import { Schema } from '#core/database/schema/schema';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createSqlOutboxBindings } from '#core/events/outbox/index';
import { createApplication } from '#core/runtime/application';

import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { createFrameworkSchemaMigration } from '../../src/core/database/migrations/frameworkSchema';
import { whileTablesEmptySql } from '../../src/core/database/migrations/rollbackGuard';
import type { Migration } from '../../src/core/database/migrations/types';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withMigrationPostgres } from '../helpers/migrationPostgres';

function required<T>(value: T | undefined): T {
	if (value === undefined) {
		throw new Error('Expected a value.');
	}

	return value;
}

const USER = `INSERT INTO users (id, name, email, email_lookup, password)
	VALUES (1, 'a', 'a@example.test', 'a@example.test', 'x')`;

function withConnection(work: (sql: SQL) => Promise<void>) {
	return withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await work(sql);
		} finally {
			await sql.close();
		}
	});
}

async function tables(sql: SQL): Promise<string[]> {
	const rows = await sql.unsafe(
		"SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
	);

	return rows.map((row: { tablename: string }) => row.tablename);
}

async function up(sql: SQL, migrations: readonly Migration[]): Promise<void> {
	for (const migration of migrations) {
		await migration.up(sql);
	}
}

async function down(sql: SQL, migrations: readonly Migration[]): Promise<void> {
	for (const migration of [...migrations].reverse()) {
		await migration.down(sql);
	}
}

for (const [choice, options] of [
	['without', {}],
	['with', { rls: true }],
] as const) {
	const rls = 'rls' in options;

	const framework = createFrameworkSchemaMigration('0001', { rls });

	const accounts = createAccountSchemaMigration('0002', options);

	test(`empty framework tables roll back ${choice} workspaces`, () =>
		withConnection(async (sql) => {
			await up(sql, [framework, accounts]);
			await down(sql, [framework, accounts]);

			expect(await tables(sql)).toEqual([]);
		}));

	test(`rows stop the rollback that would delete them ${choice} workspaces`, () =>
		withConnection(async (sql) => {
			await up(sql, [framework, accounts]);
			const before = await tables(sql);

			if (rls) {
				await sql.unsafe("INSERT INTO workspaces (id, slug) VALUES (7, 'acme')");
				await expect(accounts.down(sql)).rejects.toThrow(
					'Cannot roll back the account schema while it holds users, workspaces or a provisioning claim.',
				);
			} else {
				await sql.unsafe(USER);
				await expect(accounts.down(sql)).rejects.toThrow(
					'Cannot roll back the account schema while it holds users or a provisioning claim.',
				);
			}

			expect(await tables(sql)).toEqual(before);
		}));
}

test('the account schema migrates again over the rows its rollback left in the framework tables', () =>
	withConnection(async (sql) => {
		const accounts = createAccountSchemaMigration('0002', { rls: true });

		const local = () => sql.unsafe("INSERT INTO workspaces (slug) VALUES ('default')");

		const record = (workspace: number) =>
			sql.unsafe(
				"INSERT INTO audit_log (workspace_id, action, subject_type) VALUES ($1, 'seen', 'note')",
				[workspace],
			);

		const rows = async () => [
			...(await sql.unsafe(`SELECT 'audit' AS kept, workspace_id::int FROM audit_log
				UNION ALL SELECT 'event', workspace_id::int FROM strata_outbox_event ORDER BY kept`)),
		];

		await up(sql, [createFrameworkSchemaMigration('0001', { rls: true }), accounts]);
		await local();
		await record(1);
		await sql.unsafe("INSERT INTO strata_outbox_event VALUES ('e','n',1,1,'{}',0,'t',null)");
		await accounts.down(sql);
		await accounts.up(sql);

		expect(await rows()).toEqual([
			{ kept: 'audit', workspace_id: 1 },
			{ kept: 'event', workspace_id: 1 },
		]);
		await expect(record(2)).rejects.toMatchObject({ errno: '23503' });

		await local();
		await sql.unsafe('DELETE FROM workspaces');
		expect(await rows()).toEqual([]);
	}));

test('users hidden by row security still stop the rollback', () =>
	withConnection(async (sql) => {
		const accounts = createAccountSchemaMigration('0002', { rls: true });

		const role = `rollback_probe_${crypto.randomUUID().replaceAll('-', '')}`;

		await accounts.up(sql);
		await sql.unsafe(`CREATE ROLE ${role}`);

		try {
			await sql.unsafe(`ALTER TABLE users OWNER TO ${role}`);
			await sql.unsafe(`ALTER TABLE workspaces OWNER TO ${role}`);
			await sql.unsafe(`ALTER TABLE initial_admin_provisioning OWNER TO ${role}`);
			await sql.unsafe(`SET ROLE ${role}`);
			await expect(accounts.down(sql)).rejects.toThrow('row-level security');
		} finally {
			await sql.unsafe('RESET ROLE');
			await sql.unsafe(`REASSIGN OWNED BY ${role} TO CURRENT_USER`);
			await sql.unsafe(`DROP OWNED BY ${role}`);
			await sql.unsafe(`DROP ROLE ${role}`);
		}
	}));

test('only an application with workspaces gets the workspace tables', () =>
	withConnection(async (sql) => {
		const workspaceTables = [
			'workspace_invitations',
			'workspace_memberships',
			'workspace_removals',
			'workspaces',
		];

		const named = async () =>
			(
				await sql.unsafe(
					"SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'workspace_id' AND is_nullable = 'NO' ORDER BY table_name",
				)
			).map((row: { table_name: string }) => row.table_name);

		const plain = createAccountSchemaMigration('0002');

		await plain.up(sql);
		const shared = await tables(sql);

		// Without workspaces they name workspace 1.
		const everywhere = [
			'auth_external_identities',
			'auth_passkey_challenges',
			'auth_scim_profiles',
		];

		expect(await named()).toEqual(everywhere);
		await plain.down(sql);
		await createAccountSchemaMigration('0002', { rls: true }).up(sql);

		expect((await tables(sql)).filter((table) => !shared.includes(table))).toEqual(workspaceTables);
		expect(await named()).toEqual([...everywhere, ...workspaceTables.slice(0, -1)]);
	}));

const source = resolve(import.meta.dir, '../../src');

for (const workspaces of [false, true]) {
	test(`a freshly migrated application migrates, rolls back and migrates again, workspaces ${workspaces}`, () =>
		withMigrationPostgres(async (database) => {
			const directory = await mkdtemp(join(tmpdir(), 'strata-rollback-'));

			const migrations = [
				[
					'0001_framework',
					'createFrameworkSchemaMigration',
					'core/database/migrations/frameworkSchema',
				],
				['0002_accounts', 'createAccountSchemaMigration', 'bootstrap/auth/accountSchema'],
			] as const;

			try {
				for (const [name, factory, module] of migrations) {
					await writeFile(
						join(directory, `${name}.ts`),
						`import { ${factory} } from '${source}/${module}';\nexport default ${factory}('${name}', { rls: ${workspaces} });\n`,
					);
				}

				const environment = {
					APP_ENV: 'test',
					DATABASE_URL: database.runtimeUrl,
					MIGRATION_DATABASE_URL: database.url,
				};

				const commands = composeMigrationCommands({
					directory,
					workspaces,
					runtimeGrants: {},
				}).commands;

				const report = { log() {}, provision: false };

				expect(await commands.migrate(environment, report)).toBe(2);
				expect(await commands.rollback(environment, report)).toBe(2);
				expect(await commands.migrate(environment, report)).toBe(2);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}, 'rollback'));
}

test('a provisioning claim stops the account schema rollback', () =>
	withConnection(async (sql) => {
		const accounts = createAccountSchemaMigration('0002');

		await accounts.up(sql);
		await sql.unsafe("INSERT INTO initial_admin_provisioning (id, email) VALUES (1, 'r@x.test')");

		await expect(accounts.down(sql)).rejects.toThrow('a provisioning claim');
		expect(await tables(sql)).toContain('initial_admin_provisioning');
	}));

test('an undelivered event hidden by forced row security stops the outbox rollback', () =>
	withConnection(async (sql) => {
		const outbox = createOutboxMigration('0001', { rls: true });

		const role = `rollback_probe_${crypto.randomUUID().replaceAll('-', '')}`;

		await sql.unsafe(`CREATE ROLE ${role}`);

		try {
			await sql.unsafe(`GRANT ALL ON SCHEMA public TO ${role}`);
			await sql.unsafe(`SET ROLE ${role}`);
			await outbox.up(sql);
			await sql.unsafe('RESET ROLE');
			await sql.unsafe("INSERT INTO strata_outbox_event VALUES ('e','n',1,7,'{}',0,'t',null)");
			await sql.unsafe(
				"INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at) VALUES ('e','l','pending',3,0)",
			);
			await sql.unsafe(`SET ROLE ${role}`);

			await expect(outbox.down(sql)).rejects.toThrow('row-level security');
		} finally {
			await sql.unsafe('RESET ROLE');
			await sql.unsafe(`DROP OWNED BY ${role}`);
			await sql.unsafe(`DROP ROLE ${role}`);
		}
	}));

const GUARD = whileTablesEmptySql({
	tables: ['guarded'],
	message: 'Held.',
	statements: ['DROP TABLE guarded'],
});

test('a row another transaction has not committed yet still stops the shared guard', () =>
	withIsolatedPostgres(async (database) => {
		const options = { ...postgresUrlOptions(database.url), max: 1 };

		const writer = new SQL(options);

		const rollback = new SQL(options);

		try {
			await writer.unsafe('CREATE TABLE guarded (id INTEGER)');
			const held = await writer.reserve();

			await held.unsafe('BEGIN');
			await held.unsafe('INSERT INTO guarded VALUES (1)');
			const outcome = rollback.unsafe(GUARD).then(
				() => 'dropped',
				(error: unknown) => String(error),
			);

			const observer = new SQL(options);

			const deadline = Date.now() + 5_000;

			const waiting = async () =>
				(
					await observer.unsafe(
						"SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
					)
				).length;

			while (!(await waiting()) && Date.now() < deadline) {
				await Bun.sleep(5);
			}

			await observer.close();
			await held.unsafe('COMMIT');
			held.release();

			expect(await outcome).toContain('Held.');
		} finally {
			await writer.close();
			await rollback.close();
		}
	}));

test('the guard leaves row security as it found it for the rest of its transaction', () =>
	withConnection(async (sql) => {
		await sql.unsafe('CREATE TABLE guarded (id INTEGER)');
		await sql.begin(async (transaction) => {
			await transaction.unsafe(GUARD);
			const [setting] = await transaction.unsafe("SELECT current_setting('row_security') AS value");

			expect(setting.value).toBe('on');
		});
	}));

test('dropIfEmpty quotes mixed-case and reserved table names', () =>
	withConnection(async (sql) => {
		for (const table of ['order', 'MixedCase']) {
			await sql.unsafe(`CREATE TABLE "${table}" (id INTEGER)`);
			await sql.unsafe(`INSERT INTO "${table}" VALUES (1)`);
			const drop = () => Schema.run(sql, (schema) => void schema.dropIfEmpty(table));

			await expect(drop()).rejects.toThrow(`Cannot roll back ${table} while it contains data.`);
			await sql.unsafe(`DELETE FROM "${table}"`);
			await drop();
		}

		expect(await tables(sql)).toEqual([]);
	}));

for (const [schema, migration] of [
	['outbox', createOutboxMigration('0001')],
	['framework', createFrameworkSchemaMigration('0001')],
] as const) {
	test(`a publication under way does not deadlock with the ${schema} rollback`, () =>
		withIsolatedPostgres(async (database) => {
			const options = { ...postgresUrlOptions(database.url), max: 1 };

			const migrator = new SQL(options);

			const blocker = new SQL(options);

			const observer = new SQL(options);

			let app: ReturnType<typeof createApplication> | undefined;

			const bindings = createSqlOutboxBindings({
				connection: 'main',
				workspaces: false,
				listeners: [{ name: 'probe', event: 'published', async handle() {} }],
				invoke: (input, work) => createPersistenceInvocation(required(app))(input, work),
			});

			const waiting = async (type: string) => {
				const deadline = Date.now() + 5_000;

				while (Date.now() < deadline) {
					const rows = await observer.unsafe(
						'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = $1',
						[type],
					);

					if (rows.length) {
						return;
					}

					await Bun.sleep(5);
				}

				throw new Error(`Nothing waited on a ${type} lock.`);
			};

			try {
				await migration.up(migrator);
				// Pauses the publisher between the event it has written and its delivery.
				await migrator.unsafe(
					"CREATE FUNCTION hold() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_advisory_xact_lock(7); RETURN NULL; END'",
				);
				await migrator.unsafe(
					'CREATE TRIGGER hold AFTER INSERT ON strata_outbox_event FOR EACH ROW EXECUTE FUNCTION hold()',
				);
				app = createApplication({
					providers: [],
					services: [
						...bindings.services,
						...createDatabaseBindings({
							main: { url: database.url, max: 2 },
							preparation: [bindings.token],
						}),
					],
				});
				await app.start();
				const held = await blocker.reserve();

				await held.unsafe('SELECT pg_advisory_lock(7)');
				const publishing = app.run((scope) => {
					const outbox = scope.resolve(bindings.token);

					return scope
						.resolve(DATABASE_SESSION_TOKEN)
						.transaction((tx) => outbox.publish(tx, 'published', {}));
				});

				void publishing.catch(() => {});
				await waiting('advisory');
				const rollback = migration.down(migrator).then(
					() => 'dropped',
					(error: unknown) => String(error),
				);

				await waiting('relation');
				await held.unsafe('SELECT pg_advisory_unlock(7)');
				held.release();

				await publishing;
				expect(await rollback).toContain('undelivered events');
			} finally {
				await app?.stop();
				await Promise.all([migrator.close(), blocker.close(), observer.close()]);
			}
		}));
}
