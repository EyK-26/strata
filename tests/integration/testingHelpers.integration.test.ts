import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineRoutes, get } from '@getstrata/bootstrap/routes';
import { resourceService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { SQL } from 'bun';

import { defineApplication } from '../../src/bootstrap/application';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { createTestApp, resetTestDatabase, testEnvironment } from '../../src/bootstrap/testing';
import * as fixtures from '../../src/bootstrap/testing/fixtures';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { User } from '../helpers/definedUser';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
import { writeSourceTsconfig } from '../helpers/sourceTsconfig';

const app = defineApplication({
	name: 'helpers',
	register: {
		models: [],
		policies: [],
		jobs: [],
		listeners: [],
		providers: [],
		modules: [],
		schedule: () => {},
	},
});

const suffix = crypto.randomUUID().replaceAll('-', '');

const role = `testing_runtime_${suffix}`;

const operator = `testing_operator_${suffix}`;

async function administer(...statements: string[]) {
	const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

	try {
		for (const statement of statements) {
			await sql.unsafe(statement);
		}
	} finally {
		await sql.close();
	}
}

let root = '';

let database: Awaited<ReturnType<typeof createIsolatedPostgres>>;

let input: Record<string, string>;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-testing-helpers-'));
	await mkdir(join(root, 'src/model'), { recursive: true });
	database = await createIsolatedPostgres('testing_helpers');
	const password = crypto.randomUUID();

	const runtime = new URL(database.url);

	await administer(
		`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`,
		`CREATE ROLE ${operator} LOGIN PASSWORD '${password}' BYPASSRLS NOINHERIT`,
	);
	runtime.username = role;
	runtime.password = password;
	const operations = new URL(runtime);

	operations.username = operator;
	input = {
		TEST_DATABASE_URL: runtime.href,
		TEST_MIGRATION_DATABASE_URL: database.url,
		TEST_OPERATIONS_DATABASE_URL: operations.href,
		SESSION_SECRET: 's'.repeat(48),
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	};
});

afterAll(async () => {
	await administer(`DROP OWNED BY ${role}, ${operator}`, `DROP ROLE ${role}, ${operator}`);
	await database?.drop();
	await rm(root, { recursive: true, force: true });
});

test('a reset needs both test connections', async () => {
	await expect(resetTestDatabase(app, {}, { root })).rejects.toThrow(
		'Test reset needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL',
	);
});

test('the test database is reset and the application boots for requests, warning of a stray directory', async () => {
	const environment = testEnvironment(input, app);

	expect(environment).toBeDefined();
	await resetTestDatabase(app, input, { root });
	const output = spyOn(Bun, 'write');

	const tested = await createTestApp(app, { environment: environment ?? {}, root });

	try {
		expect((await tested.client().get('/missing')).status).toBe(404);
		expect(JSON.stringify(output.mock.calls)).toContain('src/model is not read');
	} finally {
		output.mockRestore();
		await tested.stop();
	}
});

test('a boot that fails after its services started stops them', async () => {
	const open = resourceService(createServiceToken<string>('test.resource'), {
		create: () => ({
			name: 'test.resource',
			open: async () => ({ ok: true as const, value: 'opened' }),
			close: () => void disposed++,
		}),
	});

	let disposed = 0;

	const failing = spyOn(fixtures, 'createTestFixtures').mockImplementation(() => {
		throw new Error('no fixtures');
	});

	try {
		await expect(
			createTestApp(
				defineApplication({ ...app, register: { ...app.register, providers: [open] } }),
				{
					environment: testEnvironment(input, app) ?? {},
					root,
				},
			),
		).rejects.toThrow('no fixtures');
		expect(disposed).toBe(1);
	} finally {
		failing.mockRestore();
	}
});

test('a token no boot published is refused by name', async () => {
	const tested = await createTestApp(app, { environment: testEnvironment(input, app) ?? {}, root });

	try {
		expect(() => tested.app.context.container.resolve(createServiceToken('test.absent'))).toThrow(
			'Service "test.absent" is not registered.',
		);
	} finally {
		await tested.stop();
	}
});

test('a guest request asks the definition which workspace its host serves', async () => {
	const asked: string[] = [];

	const hosted = defineApplication({
		...app,
		tenancy: 'rls',
		auth: defineAuth({ model: User, guards: ['api'] } as never),
		routes: { api: defineRoutes({ ping: get('/ping', async () => new Response('pong')) }) },
		tenants: {
			publicHost: async (host) => {
				asked.push(host);

				return 1;
			},
		},
	});

	await writeSourceTsconfig(join(root, 'tsconfig.json'));
	await mkdir(join(root, 'src/db/migrations'), { recursive: true });
	await writeFile(
		join(root, 'src/db/migrations/0001_framework.ts'),
		`import { createFrameworkSchemaMigration } from '@getstrata/core/database/migrations';
export default createFrameworkSchemaMigration('0001_framework', { rls: true });
`,
	);
	await writeFile(
		join(root, 'src/db/migrations/0002_account_schema.ts'),
		`import { createAccountSchemaMigration } from '@getstrata/bootstrap/auth/accountSchema';
export default createAccountSchemaMigration('0002_account_schema', { rls: true, scim: true });
`,
	);
	await resetTestDatabase(hosted, input, { root });
	const tested = await createTestApp(hosted, {
		environment: testEnvironment(input, hosted) ?? {},
		root,
	});

	try {
		await tested.client().get('/api/v1/ping');
		expect(asked).toContain('test.local');
	} finally {
		await tested.stop();
	}
});
