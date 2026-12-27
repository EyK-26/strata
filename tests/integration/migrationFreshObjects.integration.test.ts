import { describe, expect, test } from 'bun:test';

import { SQL } from 'bun';

import { createBunSqlPool } from '../../src/core/database/bunSql';
import { freshDatabase, runPendingMigrations } from '../../src/core/database/migrations/runner';
import { type IsolatedPostgres, withIsolatedPostgres } from '../helpers/isolatedPostgres';

const environment = { APP_ENV: 'test' };

/** Kinds any owner of the schema may create. */
const OWNED = [
	'CREATE EXTENSION hstore',
	"CREATE TYPE mood AS ENUM ('calm')",
	'CREATE TYPE pair AS (first integer, second integer)',
	'CREATE TYPE span AS RANGE (subtype = integer)',
	'CREATE DOMAIN positive AS integer CHECK (VALUE > 0)',
	'CREATE SEQUENCE numbers',
	`CREATE TABLE parents (id serial PRIMARY KEY, code integer GENERATED ALWAYS AS IDENTITY,
		feeling mood, amount positive, tags hstore)`,
	'CREATE TABLE parts (id integer, at date) PARTITION BY RANGE (at)',
	"CREATE TABLE parts_2026 PARTITION OF parts FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
	'CREATE INDEX parents_amount ON parents (amount)',
	'CREATE STATISTICS parents_statistics ON id, amount FROM parents',
	'CREATE VIEW parent_ids AS SELECT id FROM parents',
	'CREATE MATERIALIZED VIEW parent_count AS SELECT count(*) FROM parents',
	"CREATE FUNCTION same(integer, integer) RETURNS boolean LANGUAGE sql AS 'SELECT $1 = $2'",
	"CREATE FUNCTION same(text) RETURNS boolean LANGUAGE sql AS 'SELECT true'",
	"CREATE PROCEDURE noop() LANGUAGE sql AS 'SELECT 1'",
	'CREATE AGGREGATE total(integer) (sfunc = int4pl, stype = integer)',
	`CREATE FUNCTION keep_first(integer, integer) RETURNS integer LANGUAGE sql AS 'SELECT $1'`,
	`CREATE FUNCTION first_of(integer, integer) RETURNS integer LANGUAGE sql AS 'SELECT $1'`,
	`CREATE AGGREGATE ranked(ORDER BY integer) (sfunc = first_of, stype = integer)`,
	'CREATE OPERATOR === (leftarg = integer, rightarg = integer, function = same)',
	"CREATE COLLATION numeric_order (provider = icu, locale = 'en-u-kn-true')",
	"CREATE CONVERSION latin FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8",
	'CREATE TEXT SEARCH DICTIONARY words (template = simple)',
	'CREATE TEXT SEARCH CONFIGURATION plain_words (copy = simple)',
];

/** Kinds only a superuser may create. */
const SUPERUSER = [
	'CREATE TYPE unfinished',
	'CREATE OPERATOR FAMILY family USING btree',
	`CREATE OPERATOR CLASS integers FOR TYPE integer USING btree AS
		OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >,
		FUNCTION 1 btint4cmp(integer, integer)`,
	'CREATE TEXT SEARCH TEMPLATE templates (lexize = dsimple_lexize)',
	'CREATE TEXT SEARCH PARSER parsers (start = prsd_start, gettoken = prsd_nexttoken, end = prsd_end, lextypes = prsd_lextype)',
	'CREATE FOREIGN TABLE elsewhere (id integer) SERVER remote',
];

/** Every object recorded in `public`, however it is named. */
const CONTENTS = `SELECT o.type || ' ' || o.identity AS object
	FROM pg_depend d CROSS JOIN LATERAL pg_identify_object(d.classid, d.objid, 0) o
	WHERE d.refclassid = 'pg_namespace'::regclass AND d.refobjid = 'public'::regnamespace
	ORDER BY 1`;

async function freshTwice(url: string, statements: readonly string[]): Promise<string[]> {
	const db = createBunSqlPool({ url, max: 2 });

	try {
		const migrations = [
			{
				name: '0001_everything',
				up: async (connection: typeof db) => {
					for (const statement of statements) {
						await connection.unsafe(statement);
					}
				},
				down: async () => {},
			},
		];

		await runPendingMigrations(db, migrations);
		const contents = async () =>
			(await db.unsafe<{ object: string }[]>(CONTENTS)).map(({ object }) => object);

		const made = await contents();

		await freshDatabase(db, migrations, { environment });
		await freshDatabase(db, migrations, { environment });
		expect(await contents()).toEqual(made);

		return made;
	} finally {
		await db.close();
	}
}

const asSuperuser = async (database: IsolatedPostgres, statement: string) => {
	const sql = new SQL({ url: database.url, database: database.name, max: 1 });

	try {
		await sql.unsafe(statement);
	} finally {
		await sql.close();
	}
};

describe('migrate:fresh empties public of every kind of object', () => {
	test('as a superuser', async () => {
		await withIsolatedPostgres(async (database) => {
			// Servers belong to the database, not to a schema; the foreign table needs one.
			await asSuperuser(database, 'CREATE FOREIGN DATA WRAPPER wrapper');
			await asSuperuser(database, 'CREATE SERVER remote FOREIGN DATA WRAPPER wrapper');
			const made = await freshTwice(database.url, [...OWNED, ...SUPERUSER]);

			expect(made.length).toBeGreaterThan(20);
		}, 'fresh_objects');
	}, 60_000);

	test('as an owner that is no superuser, keeping what another role installed', async () => {
		await withIsolatedPostgres(async (database) => {
			const role = `fresh_owner_${crypto.randomUUID().replaceAll('-', '')}`;

			const password = crypto.randomUUID();

			await asSuperuser(database, `CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
			try {
				await asSuperuser(database, `GRANT CREATE ON DATABASE ${database.name} TO ${role}`);
				await asSuperuser(database, `ALTER SCHEMA public OWNER TO ${role}`);
				// Its members stay with it: CREATE EXTENSION would fail if it were dropped or kept in part.
				await asSuperuser(database, 'CREATE EXTENSION citext');
				const url = new URL(database.url);

				url.username = role;
				url.password = password;
				const made = await freshTwice(url.href, [...OWNED, 'CREATE TABLE names (name citext)']);

				expect(made).toContain('type public.citext');
			} finally {
				await asSuperuser(database, `DROP OWNED BY ${role} CASCADE`);
				await asSuperuser(database, `DROP ROLE ${role}`);
			}
		}, 'fresh_owner');
	}, 60_000);
});
