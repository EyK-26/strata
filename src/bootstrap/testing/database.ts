/**
 * The test database of one test file: the application's test database is migrated and kept
 * pristine as a template, the file works in its own clone of it, and every test starts from the
 * rows and sequences the clone had when it was made.
 */
import assert from 'node:assert/strict';

import { SQL, type TransactionSQL } from 'bun';

import { type ApplicationDefinition, buildApplication } from '../application/definition';
import { connectionIdentity } from '../operationsDatabase';
import { testEnvironment } from '../testDatabase';

type Environment = Readonly<Record<string, string | undefined>>;

const URL_SETTINGS = [
	'TEST_DATABASE_URL',
	'TEST_MIGRATION_DATABASE_URL',
	'TEST_OPERATIONS_DATABASE_URL',
] as const;

/** Clones in use at once, across processes: each holds the lock of one slot. */
const SLOTS = 64;

/** PostgreSQL itself waits about five seconds for other sessions before it refuses a copy. */
const COPY_WAIT_MS = 8_000;

/** The longest wait of a reset for a lock: only a transaction a test left open holds one. */
const RESET_LOCK_TIMEOUT = '5s';

/**
 * The connection limit of the copies the tests make, which no one would choose: no other database
 * is ever dropped. Unlike a comment it is set by CREATE DATABASE itself, so a killed run leaves no
 * copy unmarked.
 */
const COPY_CONNECTION_LIMIT = 918_273;

/** Where a copy keeps the rows it had, so that they never leave PostgreSQL. */
const BASELINE = 'strata_test_baseline';

const MIGRATION_LEDGER = 'framework_migrations';

interface Table {
	readonly name: string;
	/** Row-level security that also binds the owner. */
	readonly forced: boolean;
	/** A partitioned table holds its rows in its partitions, any other one only its own. */
	readonly partitioned: boolean;
}

interface Baseline {
	readonly table: string;
	readonly copy: string;
	/** The columns that take a value: all but the generated ones. */
	readonly columns: string;
}

export interface TestDatabase {
	/** The environment to boot with: the clone's connections and the test settings. */
	readonly environment: Environment;
	/** Back to the rows and sequences of a fresh clone. */
	reset(): Promise<void>;
	/** Whether a test changed what a reset does not bring back: a table, a column, a grant. */
	altered(): Promise<boolean>;
	/** Drop the clone, once every connection of the application is closed. */
	release(): Promise<void>;
}

function setting(input: Environment, name: string): string {
	const value = input[name]?.trim();

	if (!value) {
		throw new Error(
			`Set ${name} to a connection of a database used only by tests (see .env.example), then run bun run test.`,
		);
	}

	return value;
}

function quote(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`;
}

function withDatabaseName(url: string, database: string): string {
	const target = new URL(url);

	target.pathname = `/${encodeURIComponent(database)}`;

	return target.href;
}

/** One sentence naming the setting, for the ways a developer's database is wrong. */
function connectionFailure(error: unknown, name: string, url: string): Error {
	const { host, port, role } = connectionIdentity(url, name);

	const state = String(Reflect.get(Object(error), 'errno') ?? '');

	const reason =
		state === '28P01' || state === '28000'
			? `PostgreSQL at ${host}:${port} refused the password of role "${role}" (${name}).`
			: state
				? `PostgreSQL refused ${name}: ${String(Reflect.get(Object(error), 'message'))}`
				: `Tests need PostgreSQL at ${host}:${port} (${name}), which did not accept a connection. Start it, then run bun run test.`;

	return new Error(reason, { cause: error });
}

async function connect(url: string, name: string): Promise<SQL> {
	const sql = new SQL(url, { max: 1, connectionTimeout: 10 });

	try {
		await sql.unsafe('SELECT 1');
	} catch (error) {
		await sql.close({ timeout: 0 });
		throw connectionFailure(error, name, url);
	}

	return sql;
}

type DatabaseGrants = readonly { privilege: string; grantee: string | null }[];

/** The grants on the database itself, such as a revoked TEMPORARY. */
function databaseGrants(admin: SQL, database: string): Promise<DatabaseGrants> {
	return admin.unsafe<{ privilege: string; grantee: string | null }[]>(
		`SELECT a.privilege_type AS privilege, r.rolname AS grantee
		FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) a
		LEFT JOIN pg_roles r ON r.oid = a.grantee
		WHERE d.datname = $1`,
		[database],
	);
}

/** A new database, copied or not, does not take the grants of the one it stands for. */
async function applyDatabaseGrants(admin: SQL, database: string, grants: DatabaseGrants) {
	// No list of grants means the defaults, which a new database has too.
	if (grants.length) {
		await admin.unsafe(`REVOKE ALL ON DATABASE ${quote(database)} FROM PUBLIC`);
	}

	for (const { privilege, grantee } of grants) {
		await admin.unsafe(
			`GRANT ${privilege} ON DATABASE ${quote(database)} TO ${grantee === null ? 'PUBLIC' : quote(grantee)}`,
		);
	}
}

async function dropDatabase(admin: SQL, name: string): Promise<void> {
	try {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`);
	} catch {
		// Without the right to end other sessions, the drop waits for them to leave.
		await admin.unsafe(`DROP DATABASE IF EXISTS ${quote(name)}`);
	}
}

/** End the sessions that the login may end; the others have to leave by themselves. */
async function endSessions(sql: SQL, database: string, state = '%'): Promise<string[]> {
	const sessions = await sql.unsafe<{ pid: number; query: string }[]>(
		`SELECT pid, query FROM pg_stat_activity
		WHERE datname = $1 AND pid <> pg_backend_pid() AND COALESCE(state, '') LIKE $2`,
		[database, state],
	);

	const ended: string[] = [];

	for (const { pid, query } of sessions) {
		try {
			await sql.unsafe('SELECT pg_terminate_backend($1)', [pid]);
			ended.push(query);
		} catch {
			// The session of a role this login is no member of.
		}
	}

	return ended;
}

/**
 * The schemas migrations made: `migrate:fresh` empties `public` only. One that holds an extension
 * another role installed stays, since dropping the schema would take the extension with it.
 */
async function dropOwnSchemas(url: string): Promise<void> {
	const sql = await connect(url, 'TEST_MIGRATION_DATABASE_URL');

	try {
		const schemas = await sql.unsafe<{ name: string }[]>(
			`SELECT quote_ident(nspname) AS name FROM pg_namespace n
			WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\\_%'
				AND pg_get_userbyid(nspowner) = current_user
				AND NOT EXISTS (SELECT 1 FROM pg_depend
					WHERE classid = 'pg_namespace'::regclass AND objid = n.oid AND deptype = 'e')
				AND NOT EXISTS (SELECT 1 FROM pg_extension
					WHERE extnamespace = n.oid AND extowner <> current_user::regrole)`,
		);

		for (const { name } of schemas) {
			await sql.unsafe(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
		}
	} finally {
		await sql.close();
	}
}

/**
 * The test database is migrated. When the file of an applied migration is gone it is
 * emptied and migrated again, as `migrate:fresh --test` does, with the schemas of the migration
 * login, which a test database holds nothing else in.
 */
async function migrateTemplate(
	app: ApplicationDefinition,
	environment: Environment,
	root: string | undefined,
	admin: SQL,
	template: string,
): Promise<void> {
	const { migrations } = await buildApplication(app, { root, environment });

	// A database that does not exist yet has no status; migrating creates it.
	const status = await migrations.status(environment).catch(() => []);

	// Creating and altering roles needs a superuser; without one they exist already.
	const [login] = await admin.unsafe<{ provision: boolean }[]>(
		`SELECT has_table_privilege('pg_catalog.pg_authid', 'UPDATE') AS provision`,
	);

	const report = { log: () => {}, provision: login?.provision === true };

	if (status.some(({ status }) => status === 'missing')) {
		// Such as an open database console, whose locks the reset would wait for.
		await endSessions(admin, template);
		await dropOwnSchemas(setting(environment, 'MIGRATION_DATABASE_URL'));
		await migrations.fresh(environment, report);
	} else {
		await migrations.migrate(environment, report);
	}
}

/**
 * Whether `name`, a copy's, is free: no database has it, one the tests made does, or one whose
 * drop was interrupted, which PostgreSQL marks with -2 and nobody can use.
 */
async function replaceable(admin: SQL, name: string): Promise<boolean> {
	const [found] = await admin.unsafe<{ limit: number }[]>(
		'SELECT datconnlimit AS limit FROM pg_database WHERE datname = $1',
		[name],
	);

	return !found || found.limit === COPY_CONNECTION_LIMIT || found.limit === -2;
}

async function createClone(admin: SQL, template: string, clone: string, role: string) {
	await dropDatabase(admin, clone);
	// Such as an open database console: PostgreSQL copies only a database nobody is connected to.
	await endSessions(admin, template);

	const deadline = Date.now() + COPY_WAIT_MS;

	for (;;) {
		try {
			await admin.unsafe(
				`CREATE DATABASE ${quote(clone)} TEMPLATE ${quote(template)} CONNECTION LIMIT ${COPY_CONNECTION_LIMIT}`,
			);

			return;
		} catch (error) {
			const state = String(Reflect.get(Object(error), 'errno') ?? '');

			if (state === '55006' && Date.now() < deadline) {
				await Bun.sleep(100);
				continue;
			}

			const reason =
				state === '55006'
					? `Close the connections to "${template}": tests copy it and nothing may be connected while they do.`
					: String(Reflect.get(Object(error), 'message')).includes('copy')
						? `Role "${role}" of TEST_MIGRATION_DATABASE_URL may not copy "${template}": make it the owner (ALTER DATABASE ${quote(template)} OWNER TO ${quote(role)}).`
						: `Role "${role}" of TEST_MIGRATION_DATABASE_URL needs CREATEDB (ALTER ROLE ${quote(role)} CREATEDB).`;

			// Any other failure speaks for itself.
			throw state === '55006' || state === '42501' ? new Error(reason, { cause: error }) : error;
		}
	}
}

/** Whether the owner can delete with triggers and foreign keys off, and reads past row security. */
async function privileges(sql: SQL) {
	const [row] = await sql.unsafe<{ bypass: boolean; replica: boolean }[]>(
		`SELECT rolsuper OR rolbypassrls AS bypass,
			(rolsuper OR has_parameter_privilege(current_user, 'session_replication_role', 'SET'))
				AND (rolsuper OR rolbypassrls) AS replica
		FROM pg_roles WHERE rolname = current_user`,
	);

	return { bypass: row?.bypass === true, replica: row?.replica === true };
}

/** Row security that binds the owner is lifted for `work`, in one transaction of a throwaway clone. */
async function seeingAll<T>(
	sql: SQL,
	tables: readonly Table[],
	bypass: boolean,
	work: (transaction: TransactionSQL) => Promise<T>,
	setting?: string,
): Promise<T> {
	const forced = bypass ? [] : tables.filter((table) => table.forced);

	return sql.begin(async (transaction) => {
		if (setting) {
			await transaction.unsafe(setting);
		}

		for (const { name } of forced) {
			await transaction.unsafe(`ALTER TABLE ${name} NO FORCE ROW LEVEL SECURITY`);
		}

		const result = await work(transaction);

		for (const { name } of forced) {
			await transaction.unsafe(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
		}

		return result;
	});
}

async function readTables(sql: SQL): Promise<Table[]> {
	return sql.unsafe<{ name: string; forced: boolean; partitioned: boolean }[]>(
		`SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relforcerowsecurity AS forced,
			c.relkind = 'p' AS partitioned
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> '${MIGRATION_LEDGER}'
			AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
			-- A schema the login may not use is another role's business.
			AND has_schema_privilege(n.oid, 'USAGE')
		ORDER BY 1`,
	);
}

/** The objects a migration makes, each with what an ALTER of it changes. */
async function schemaState(sql: SQL): Promise<string> {
	const [row] = await sql.unsafe<{ state: string }[]>(
		`WITH own AS (
			SELECT oid FROM pg_namespace
			WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', '${BASELINE}')
		)
		SELECT md5(concat(
			(SELECT string_agg(concat_ws(' ', c.oid, relname, relrowsecurity, relacl), ',' ORDER BY c.oid)
				FROM pg_class c JOIN own ON own.oid = relnamespace),
			(SELECT string_agg(concat_ws(' ', attrelid, attnum, a.xmin), ',' ORDER BY attrelid, attnum)
				FROM pg_attribute a JOIN pg_class c ON c.oid = attrelid JOIN own ON own.oid = relnamespace),
			(SELECT string_agg(concat_ws(' ', k.oid, k.xmin), ',' ORDER BY k.oid)
				FROM pg_constraint k JOIN own ON own.oid = connamespace),
			(SELECT string_agg(concat_ws(' ', p.oid, p.xmin), ',' ORDER BY p.oid)
				FROM pg_proc p JOIN own ON own.oid = pronamespace),
			(SELECT string_agg(concat_ws(' ', oid, xmin), ',' ORDER BY oid) FROM pg_policy),
			(SELECT string_agg(concat_ws(' ', oid, tgname), ',' ORDER BY oid) FROM pg_trigger)
		)) AS state`,
	);

	return row?.state ?? '';
}

/** A role sees and may end its own sessions, so each of the application's logins looks. */
async function endOpenTransactions(database: string, urls: readonly string[]): Promise<string[]> {
	const statements: string[] = [];

	for (const url of urls) {
		const sql = await connect(url, 'TEST_DATABASE_URL');

		try {
			statements.push(...(await endSessions(sql, database, 'idle in transaction%')));
		} finally {
			await sql.close();
		}
	}

	return statements;
}

/**
 * What a fresh copy holds, and the way back to it. The rows are kept in tables of the copy
 * itself, so that every value of every type comes back as it was.
 */
async function snapshot(sql: SQL, database: string, urls: readonly string[]) {
	const tables = await readTables(sql);

	const { bypass, replica } = await privileges(sql);

	const baseline = await seeingAll(sql, tables, bypass, async (transaction) => {
		const found: Baseline[] = [];

		await transaction.unsafe(`CREATE SCHEMA ${BASELINE}`);

		for (const { name, partitioned } of tables) {
			// Without the rows of the tables that inherit from it: those are copied as their own.
			const rows = partitioned ? name : `ONLY ${name}`;

			const [any] = await transaction.unsafe(`SELECT 1 FROM ${rows} LIMIT 1`);

			if (any) {
				const copy = `${BASELINE}.t${found.length}`;

				await transaction.unsafe(`CREATE TABLE ${copy} AS SELECT * FROM ${rows}`);

				const [columns] = await transaction.unsafe<{ list: string }[]>(
					`SELECT string_agg(format('%I', attname), ', ' ORDER BY attnum) AS list FROM pg_attribute
					WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''`,
					[name],
				);

				found.push({ table: name, copy, columns: columns?.list ?? '' });
			}
		}

		return found;
	});

	const sequences = await sql.unsafe<{ name: string; value: string; called: boolean }[]>(
		`SELECT format('%I.%I', schemaname, sequencename) AS name,
			COALESCE(last_value, start_value)::text AS value, last_value IS NOT NULL AS called
		FROM pg_sequences WHERE has_schema_privilege(schemaname, 'USAGE')`,
	);

	// In the order they were made, so that one that reads another is refreshed after it.
	const views = await sql.unsafe<{ name: string; data: string }[]>(
		`SELECT format('%I.%I', n.nspname, c.relname) AS name,
			CASE WHEN c.relispopulated THEN 'WITH DATA' ELSE 'WITH NO DATA' END AS data
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relkind = 'm' AND has_schema_privilege(n.oid, 'USAGE') ORDER BY c.oid`,
	);

	const sequenceReset = sequences
		.map(
			({ name, value, called }) => `setval('${name.replaceAll("'", "''")}', ${value}, ${called})`,
		)
		.join(', ');

	const every = tables.map(({ name }) => name).join(', ');

	const clear = replica
		? `DO $reset$ BEGIN
			SET LOCAL session_replication_role = replica;
			${tables.map(({ name }) => `IF EXISTS (SELECT 1 FROM ${name}) THEN DELETE FROM ${name}; END IF;`).join('\n')}
		END $reset$`
		: `TRUNCATE ${every} CASCADE`;

	// One statement, at whose end the foreign keys are checked: rows may refer to each other.
	const restore = `WITH ${baseline
		.map(
			({ table, copy, columns }, index) =>
				`r${index} AS (INSERT INTO ${table} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM ${copy})`,
		)
		.join(', ')} SELECT`;

	/** The application's triggers must not run again for rows that already passed them. */
	const triggers = async (transaction: TransactionSQL, state: 'DISABLE' | 'ENABLE') => {
		for (const { table } of replica ? [] : baseline) {
			await transaction.unsafe(`ALTER TABLE ${table} ${state} TRIGGER USER`);
		}
	};

	const rewrite = () =>
		seeingAll(
			sql,
			tables,
			bypass,
			async (transaction) => {
				if (tables.length) {
					await transaction.unsafe(clear);
				}

				if (baseline.length) {
					await triggers(transaction, 'DISABLE');
					await transaction.unsafe(restore);
					// A deferred check still waiting would refuse the ALTER that follows.
					await transaction.unsafe('SET CONSTRAINTS ALL IMMEDIATE');
					await triggers(transaction, 'ENABLE');
				}

				// A SELECT of nothing is valid: an application may have no sequence.
				await transaction.unsafe(`SELECT ${sequenceReset}`);

				for (const { name, data } of views) {
					await transaction.unsafe(`REFRESH MATERIALIZED VIEW ${name} ${data}`);
				}
			},
			`SET LOCAL lock_timeout = '${RESET_LOCK_TIMEOUT}'`,
		);

	return async () => {
		try {
			await rewrite();
		} catch (error) {
			if (Reflect.get(Object(error), 'errno') !== '55P03') {
				throw error;
			}

			// Ended, so that the tests that follow do not wait for it too.
			const [statement] = await endOpenTransactions(database, urls);

			throw new Error(
				`A test left a transaction open in the test database: await every query, and commit or roll back what you begin.${statement ? ` Its last statement: ${statement}` : ''}`,
				{ cause: error },
			);
		}
	};
}

export async function prepareTestDatabase(
	app: ApplicationDefinition,
	input: Environment,
	root: string | undefined,
): Promise<TestDatabase> {
	const migration = setting(input, 'TEST_MIGRATION_DATABASE_URL');

	setting(input, 'TEST_DATABASE_URL');

	if (app.tenancy === 'rls') {
		setting(input, 'TEST_OPERATIONS_DATABASE_URL');
	}

	// The settings it selects are all present: each was required above.
	const selected = { ...testEnvironment(input, app) };

	const { database: template, role } = connectionIdentity(migration, 'TEST_MIGRATION_DATABASE_URL');

	// The test database is rebuilt when its migrations change, so its name has to say what it is.
	if (!/(^|[_-])test($|[_-])/i.test(template)) {
		throw new Error(
			`Tests rebuild and copy their database, so its name must contain "test", as in "shop_test": TEST_DATABASE_URL names "${template}".`,
		);
	}

	// Room for the suffix of a copy within PostgreSQL's 63 characters.
	assert(
		Buffer.byteLength(template) <= 59,
		`The test database name "${template}" is too long for its copies; keep it under 60 bytes.`,
	);

	const admin = await connect(
		withDatabaseName(migration, 'postgres'),
		'TEST_MIGRATION_DATABASE_URL',
	);

	const lock = async (statement: string, key: string) => {
		const [row] = await admin.unsafe<{ taken: boolean | string }[]>(statement, [key]);

		return row?.taken;
	};

	try {
		await lock('SELECT pg_advisory_lock(hashtext($1)) AS taken', `strata.test:${template}`);

		await migrateTemplate(
			app,
			Object.freeze({ ...selected, MIGRATION_DATABASE_URL: migration }),
			root,
			admin,
			template,
		);

		let clone = '';

		for (let slot = 0; !clone; slot++) {
			const name = `${template}_w${slot}`;

			assert(
				slot < SLOTS,
				`No name is free for a copy of "${template}": ${SLOTS} test files hold one, or databases named "${template}_w0" and on are not copies the tests made.`,
			);

			const key = `strata.test:${name}`;

			if (await lock('SELECT pg_try_advisory_lock(hashtext($1)) AS taken', key)) {
				if (await replaceable(admin, name)) {
					clone = name;
				} else {
					await lock('SELECT pg_advisory_unlock(hashtext($1)) AS taken', key);
				}
			}
		}

		await createClone(admin, template, clone, role);
		await applyDatabaseGrants(admin, clone, await databaseGrants(admin, template));
		await lock('SELECT pg_advisory_unlock(hashtext($1)) AS taken', `strata.test:${template}`);

		const settings: Record<string, string | undefined> = { ...input };

		for (const name of URL_SETTINGS) {
			const url = input[name]?.trim();

			if (url) {
				settings[name] = withDatabaseName(url, clone);
			}
		}

		const environment = { ...testEnvironment(settings, app) };

		for (const name of URL_SETTINGS) {
			const url = settings[name];

			if (url && (name !== 'TEST_OPERATIONS_DATABASE_URL' || app.tenancy === 'rls')) {
				await (await connect(url, name)).close();
			}
		}

		const owner = await connect(withDatabaseName(migration, clone), 'TEST_MIGRATION_DATABASE_URL');

		const reset = await snapshot(
			owner,
			clone,
			URL_SETTINGS.flatMap((name) => (settings[name] ? [settings[name]] : [])),
		);

		const migrated = await schemaState(owner);

		return Object.freeze({
			environment,
			reset,
			altered: async () => (await schemaState(owner)) !== migrated,
			async release() {
				await owner.close();

				try {
					await dropDatabase(admin, clone);
				} finally {
					await admin.close();
				}
			},
		});
	} catch (error) {
		await admin.close();
		throw error;
	}
}
