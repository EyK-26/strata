import { afterAll, describe, expect, mock, test } from 'bun:test';

const runtimePath = new URL('../../src/core/runtime/application.ts', import.meta.url).pathname;

const invocationPath = new URL('../../src/bootstrap/persistenceInvocation.ts', import.meta.url)
	.pathname;

// Capture values, not the live module namespace that Bun updates when a module is mocked.
const originalRuntime = { ...(await import(runtimePath)) };

const originalInvocation = { ...(await import(invocationPath)) };

const environment = {
	APP_ENV: process.env.APP_ENV,
	NODE_ENV: process.env.NODE_ENV,
	DATABASE_URL: process.env.DATABASE_URL,
};

const state: {
	starts: number;
	stops: number;
	invocations: number;
	policyRuns: number;
	statements: Array<{ text: string; params: readonly unknown[] }>;
	stopMode: 'success' | 'throw' | 'report';
	currentDatabase: string;
	clientSettings: string | null;
	cleanup: unknown;
	report: object;
} = {
	starts: 0,
	stops: 0,
	invocations: 0,
	policyRuns: 0,
	statements: [],
	stopMode: 'success',
	currentDatabase: 'db_test',
	clientSettings: null,
	cleanup: undefined,
	report: { successful: false },
};

const root = {};

const selected = {
	async execute(statement: { text: string; params: readonly unknown[] }) {
		state.statements.push(statement);

		return statement.text === FIXTURE_CONNECTION_CHECK
			? [{ name: state.currentDatabase, client_settings: state.clientSettings }]
			: [];
	},
};

mock.module(runtimePath, () => ({
	...originalRuntime,
	createApplication: () => ({
		async start() {
			state.starts++;
		},
		async stop(options: { reason: string }) {
			state.stops++;
			expect(options.reason).toBe('fixture schema command complete');

			if (state.stopMode === 'throw') {
				throw state.cleanup;
			}

			return state.stopMode === 'report' ? state.report : { successful: true };
		},
	}),
}));
mock.module(invocationPath, () => ({
	...originalInvocation,
	createPersistenceInvocation: (_application: unknown, connection: string) => {
		expect(connection).toBe('main');

		return async (
			envelope: unknown,
			work: (ports: {
				database: object;
				policy: {
					run: (
						database: object,
						policy: unknown,
						body: (database: typeof selected) => Promise<unknown>,
					) => Promise<unknown>;
				};
			}) => Promise<unknown>,
		) => {
			state.invocations++;
			expect(envelope).toEqual({
				kind: 'command',
				actor: { kind: 'system', policy: 'fixture.schema-command' },
			});

			return work({
				database: root,
				policy: {
					async run(database, policy, body) {
						state.policyRuns++;
						expect(database).toBe(root);
						expect(policy).toEqual({ kind: 'bypass' });

						return body(selected);
					},
				},
			});
		};
	},
}));
// This is the ACTUAL frozen source module, not a copied owner body. Only orchestration
// dependencies are controlled; this suite makes no native ACK/cleanup protocol claim.
const {
	fixtureDatabaseTarget,
	fixtureDatabaseUrl,
	withFixtureSchema,
	FIXTURE_CONNECTION_CHECK,
	FIXTURE_SCHEMA_LOCK_KEY,
} = await import('../../src/db/fixtureSchemaOwner');

function reset() {
	Object.assign(state, {
		starts: 0,
		stops: 0,
		invocations: 0,
		policyRuns: 0,
		statements: [],
		stopMode: 'success',
		currentDatabase: 'db_test',
		clientSettings: null,
		cleanup: undefined,
		report: { successful: false },
	});
	process.env.APP_ENV = 'testing';
	process.env.NODE_ENV = 'test';
}

function assertOwnedWork() {
	expect(state.starts).toBe(1);
	expect(state.stops).toBe(1);
	expect(state.invocations).toBe(1);
	expect(state.policyRuns).toBe(1);
	expect(state.statements).toEqual([
		{ text: 'SELECT pg_advisory_xact_lock($1)', params: [FIXTURE_SCHEMA_LOCK_KEY] },
		{ text: FIXTURE_CONNECTION_CHECK, params: [] },
	]);
}

async function failure(work: () => Promise<unknown>) {
	try {
		await work();

		return { failed: false as const };
	} catch (error) {
		return { failed: true as const, error };
	}
}

afterAll(async () => {
	mock.module(runtimePath, () => originalRuntime);
	mock.module(invocationPath, () => originalInvocation);
	for (const [key, value] of Object.entries(environment)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}

	expect((await import(runtimePath)).createApplication).toBe(originalRuntime.createApplication);
	expect((await import(invocationPath)).createPersistenceInvocation).toBe(
		originalInvocation.createPersistenceInvocation,
	);
});

test('fixture target guards reject production, invalid protocol and missing path before any owner starts', async () => {
	reset();
	for (const [mode, node] of [
		['production', 'test'],
		['staging', 'test'],
		['testing', 'production'],
	] as const) {
		process.env.APP_ENV = mode;
		process.env.NODE_ENV = node;
		await expect(
			withFixtureSchema(
				async () => {
					throw Error('must not enter');
				},
				{ databaseUrl: 'postgres://u:p@fixture/db_test' },
			),
		).rejects.toThrow('disabled outside development/test');
	}

	process.env.APP_ENV = 'testing';
	process.env.NODE_ENV = 'test';
	for (const url of [
		'not a URL',
		'sqlite://:memory:',
		'redis://fixture/db',
		'postgres://u:p@fixture',
		'postgres://u:p@fixture/',
	]) {
		await expect(
			withFixtureSchema(
				async () => {
					throw Error('must not enter');
				},
				{ databaseUrl: url },
			),
		).rejects.toThrow('must be a PostgreSQL database URL');
	}

	process.env.DATABASE_URL = ' ';
	await expect(
		withFixtureSchema(async () => {
			throw Error('must not enter');
		}),
	).rejects.toThrow('Fixture DATABASE_URL is required');
	expect(fixtureDatabaseUrl({ databaseUrl: ' postgresql://u:p@fixture/validated_test ' })).toBe(
		'postgresql://u:p@fixture:5432/validated_test',
	);
	expect(state.starts).toBe(0);
	expect(state.stops).toBe(0);
	expect(state.invocations).toBe(0);
	expect(state.statements).toEqual([]);
});

test('fixture owner returns successful work after observing clean stop', async () => {
	reset();
	const result = { owned: true };

	let work = 0;

	expect(
		await withFixtureSchema(
			async () => {
				work++;
				expect(state.stops).toBe(0);

				return result;
			},
			{ databaseUrl: 'postgres://u:p@fixture/db_test' },
		),
	).toBe(result);
	expect(work).toBe(1);
	assertOwnedWork();
});

test('fixture owner refuses a connection that reached another database before any work', async () => {
	reset();
	state.currentDatabase = 'hiroapp_test';
	let work = 0;

	await expect(
		withFixtureSchema(
			async () => {
				work++;
			},
			{ databaseUrl: 'postgres://u:p@fixture/db_test' },
		),
	).rejects.toThrow('Fixture connection reached database "hiroapp_test", expected "db_test".');
	expect(work).toBe(0);
	assertOwnedWork();
});

test('fixture owner refuses a connection whose client changed settings, such as PGOPTIONS search_path', async () => {
	reset();
	state.clientSettings = 'search_path';
	let work = 0;

	await expect(
		withFixtureSchema(
			async () => {
				work++;
			},
			{ databaseUrl: 'postgres://u:p@fixture/db_test' },
		),
	).rejects.toThrow(
		'Fixture connection carries client settings (search_path), usually from PGOPTIONS.',
	);
	expect(work).toBe(0);
	assertOwnedWork();
});

for (const primary of [undefined, null, false, 0, '', new Error('original work failure')]) {
	for (const mode of ['primary-only', 'both'] as const) {
		test(`fixture owner retains ${String(primary)} work identity with ${mode} cleanup`, async () => {
			reset();
			const cleanup = new Error('original cleanup failure');

			if (mode === 'both') {
				state.stopMode = 'throw';
				state.cleanup = cleanup;
			}

			let work = 0;

			const caught = await failure(() =>
				withFixtureSchema(
					async () => {
						work++;
						throw primary;
					},
					{ databaseUrl: 'postgres://u:p@fixture/db_test' },
				),
			);

			expect(caught.failed).toBe(true);

			if (!caught.failed) {
				throw Error('Expected original work failure');
			}

			if (mode === 'primary-only') {
				expect(caught.error).toBe(primary);
			} else {
				expect(caught.error).toBeInstanceOf(AggregateError);

				if (!(caught.error instanceof AggregateError)) {
					throw Error('Expected work/cleanup aggregate');
				}

				const aggregate = caught.error;

				expect(aggregate.errors).toHaveLength(2);
				expect(aggregate.errors[0]).toBe(primary);
				expect(aggregate.errors[1]).toBe(cleanup);
			}

			expect(work).toBe(1);
			assertOwnedWork();
		});
	}
}

for (const mode of ['throw', 'report'] as const) {
	test(`fixture owner observes cleanup-only ${mode} without inventing work failure`, async () => {
		reset();
		state.stopMode = mode;
		const cleanup = new Error('cleanup only');

		const report = { successful: false, sentinel: { exact: true } };

		state.cleanup = cleanup;
		state.report = report;
		let work = 0;

		const caught = await failure(() =>
			withFixtureSchema(
				async () => {
					work++;

					return 42;
				},
				{ databaseUrl: 'postgres://u:p@fixture/db_test' },
			),
		);

		expect(caught.failed).toBe(true);

		if (!caught.failed) {
			throw Error('Expected cleanup failure');
		}

		if (mode === 'throw') {
			expect(caught.error).toBe(cleanup);
		} else {
			expect(caught.error).toBeInstanceOf(Error);

			if (!(caught.error instanceof Error)) {
				throw Error('Expected unsuccessful-stop error');
			}

			expect(caught.error.cause).toBe(report);
		}

		expect(work).toBe(1);
		assertOwnedWork();
	});
}

describe('the fixture target is judged by its own database name', () => {
	const env = { APP_ENV: 'test' };

	test.each([
		'postgresql://postgres:postgres@localhost:54329/bun_testing_test',
		'postgres://u:p@fixture:5432/app_test',
		'postgres://u:p@fixture:6543/test',
		'postgres://u:p@fixture:5432/TESTING',
		'postgres://fixture_user@[::1]:5432/app_test',
		'postgres://u:p@fixture:5432/app_test?sslmode=require',
	])('accepts %s as written', (databaseUrl) => {
		expect(fixtureDatabaseUrl({ databaseUrl, env })).toBe(databaseUrl);
	});

	test('returns the URL rebuilt from what it checked, not the input', () => {
		expect(
			fixtureDatabaseUrl({ databaseUrl: 'postgres://u:p@fixture:5432/app%5Ftest#x', env }),
		).toBe('postgres://u:p@fixture:5432/app_test');
		expect(
			fixtureDatabaseUrl({
				databaseUrl: 'postgres://u:p@fixture:5432/app_test?SSLMODE=disable',
				env,
			}),
		).toBe('postgres://u:p@fixture:5432/app_test?sslmode=disable');
	});

	test('names the default port, so PGPORT cannot choose another server', () => {
		expect(fixtureDatabaseUrl({ databaseUrl: 'postgres://u:p@fixture/app_test', env })).toBe(
			'postgres://u:p@fixture:5432/app_test',
		);
		expect(fixtureDatabaseUrl({ databaseUrl: 'postgres://u:p@[::1]/app_test', env })).toBe(
			'postgres://u:p@[::1]:5432/app_test',
		);
	});

	test.each([
		['an application database', 'postgresql://postgres:postgres@localhost:5432/strata'],
		['a host named test', 'postgres://user:secret@test/production'],
		['a user named test', 'postgres://test:secret@fixture/production'],
		['a test segment in the query', 'postgres://u:p@fixture/production?options=/test'],
		['test inside a longer word', 'postgres://u:p@fixture/contest'],
	])('refuses %s', (_label, databaseUrl) => {
		expect(() => fixtureDatabaseUrl({ databaseUrl, env })).toThrow('Refusing fixture database "');
	});

	test.each([
		['dbname', 'postgres://u:p@fixture/app_test?dbname=prod'],
		['DBNAME', 'postgres://u:p@fixture/app_test?DBNAME=prod'],
		['DbName', 'postgres://u:p@fixture/app_test?DbName=prod'],
		['database', 'postgres://u:p@fixture/app_test?database=prod'],
		['user', 'postgres://u:p@fixture/app_test?user=owner'],
		['host', 'postgres://u:p@fixture/app_test?host=prod.internal'],
		['a second sslmode', 'postgres://u:p@fixture/app_test?sslmode=require&sslmode=disable'],
	])('refuses a %s query parameter, which the driver could read', (_label, databaseUrl) => {
		expect(() => fixtureDatabaseUrl({ databaseUrl, env })).toThrow(
			'accepts no query parameters other than sslmode',
		);
	});

	test.each([
		['a host list', 'postgres://a,b/app_test'],
		['an encoded socket path', 'postgres://%2Fvar%2Frun%2Fpostgresql/app_test'],
	])('refuses %s', (_label, databaseUrl) => {
		expect(() => fixtureDatabaseUrl({ databaseUrl, env })).toThrow('must name one host');
	});

	test('refuses a nested or undecodable path', () => {
		for (const databaseUrl of [
			'postgres://u:p@fixture/app_test/x',
			'postgres://u:p@fixture/app%E0_test',
		]) {
			expect(() => fixtureDatabaseUrl({ databaseUrl, env })).toThrow(
				'must be a PostgreSQL database URL',
			);
		}
	});

	describe('PostgreSQL keeps 63 bytes of a name, so a longer one is refused', () => {
		const url = (name: string) => `postgres://u:p@fixture:5432/${encodeURIComponent(name)}`;

		test.each([
			['ASCII', `${'a'.repeat(58)}_test`, `${'a'.repeat(59)}_test`],
			['two-byte', `${'é'.repeat(29)}_test`, `${'é'.repeat(29)}a_test`],
		])('%s: 63 bytes connects, 64 bytes is refused', (_label, fits, tooLong) => {
			expect(new TextEncoder().encode(fits)).toHaveLength(63);
			expect(new TextEncoder().encode(tooLong)).toHaveLength(64);
			expect(fixtureDatabaseTarget({ databaseUrl: url(fits), env })).toEqual({
				url: url(fits),
				database: fits,
			});
			expect(() => fixtureDatabaseUrl({ databaseUrl: url(tooLong), env })).toThrow(
				`Fixture database name "${tooLong}" is longer than 63 bytes`,
			);
		});

		test('the override does not lift the limit', () => {
			expect(() =>
				fixtureDatabaseUrl({
					databaseUrl: url('a'.repeat(64)),
					env: { ...env, STRATA_ALLOW_TEST_DB_RESET: '1' },
				}),
			).toThrow('is longer than 63 bytes');
		});
	});

	test('STRATA_ALLOW_TEST_DB_RESET=1 lifts the name rule but never production', () => {
		const databaseUrl = 'postgresql://postgres:postgres@localhost:5432/prod';

		expect(
			fixtureDatabaseUrl({ databaseUrl, env: { ...env, STRATA_ALLOW_TEST_DB_RESET: '1' } }),
		).toBe(databaseUrl);
		expect(() =>
			fixtureDatabaseUrl({
				databaseUrl,
				env: { APP_ENV: 'production', STRATA_ALLOW_TEST_DB_RESET: '1' },
			}),
		).toThrow('disabled outside development/test');
	});

	test('reads the environment it is given, not the process', () => {
		expect(() =>
			fixtureDatabaseUrl({ env: { APP_ENV: 'test', DATABASE_URL: 'postgres://u:p@fixture/prod' } }),
		).toThrow('Refusing fixture database "prod"');
		expect(() =>
			fixtureDatabaseUrl({ env: { DATABASE_URL: 'postgres://u:p@fixture/app_test' } }),
		).toThrow('disabled outside development/test');
	});
});

describe('fixture credentials must belong to the selected URL', () => {
	const env = { APP_ENV: 'test', PGUSER: 'ambient_user', PGPASSWORD: 'ambient_password' };

	test.each([
		'postgres://localhost/app_test',
		'postgres://:password@localhost/app_test',
		'postgres://%20@localhost/app_test',
	])('refuses a missing login even when PGUSER is set: %s', (databaseUrl) => {
		expect(() => fixtureDatabaseTarget({ databaseUrl, env })).toThrow('explicit login');
	});

	test.each([
		'postgres://fixture_user@db.internal/app_test',
		'postgres://fixture_user:@db.internal/app_test',
	])('refuses a missing remote password even when PGPASSWORD is set: %s', (databaseUrl) => {
		expect(() => fixtureDatabaseTarget({ databaseUrl, env })).toThrow('explicit password');
	});

	test.each(['localhost', '127.0.0.1', '[::1]'])(
		'keeps an explicit local non-password login at %s',
		(host) => {
			const databaseUrl = `postgres://fixture_user@${host}:5432/app_test`;

			expect(fixtureDatabaseTarget({ databaseUrl, env })).toEqual({
				url: databaseUrl,
				database: 'app_test',
			});
		},
	);

	test.each([
		'postgres://user%E0:password@localhost/app_test',
		'postgres://user:password%E0@localhost/app_test',
	])('refuses undecodable credentials: %s', (databaseUrl) => {
		expect(() => fixtureDatabaseTarget({ databaseUrl, env })).toThrow('PostgreSQL database URL');
	});
});
