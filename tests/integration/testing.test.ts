import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { CORE_CACHE_TOKEN } from '@getstrata/bootstrap/config';
import { HTTP_PERSISTENCE_OPTIONS } from '@getstrata/bootstrap/httpPersistence';
import type {
	ExecutionPersistence,
	HttpPersistenceOptions,
} from '@getstrata/bootstrap/persistenceContracts';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';

import { createTestApp } from '../../src/testing/createTestApp';
import { pinSeededIntegrationEnv } from '../helpers/integrationEnv';
import { createIsolatedPostgres, type IsolatedPostgres } from '../helpers/isolatedPostgres';

describe('createTestApp', () => {
	const apps: Array<Awaited<ReturnType<typeof createTestApp>>> = [];

	let database: IsolatedPostgres;

	beforeAll(async () => {
		pinSeededIntegrationEnv();
		database = await createIsolatedPostgres('test_app');
	});

	afterAll(async () => {
		for (const app of apps) {
			await app.stop();
		}

		await database.drop();
	});

	test('needs a database URL or an application', async () => {
		const failure = createTestApp();

		await expect(failure).rejects.toThrow(TypeError);
		await expect(failure).rejects.toThrow(/`databaseUrl`.*`application`/);
	});

	test('the default application uses the given PostgreSQL database', async () => {
		const app = await createTestApp({ databaseUrl: database.url });

		apps.push(app);

		const name = await app.application.run(
			{ kind: 'command', actor: { kind: 'system', policy: 'test.database' } },
			(scope) =>
				scope
					.resolve(DATABASE_SESSION_TOKEN)
					.connection('test')
					.execute<{ name: string }>({ text: 'SELECT current_database() AS name', params: [] }),
		);

		expect(name).toEqual([{ name: database.name }]);
	});

	test('an explicit application is used as given, without a database URL', async () => {
		const app = await createTestApp({
			application: {
				connection: 'own',
				definition: {
					providers: [],
					services: createDatabaseBindings({
						default: 'own',
						connections: { own: { driver: 'pgsql', url: database.url } },
					}),
				},
			},
		});

		apps.push(app);

		expect((await fetch(`${app.baseUrl}/health`)).status).toBe(200);
	});

	test('starts a test server with health routes', async () => {
		const app = await createTestApp({ databaseUrl: database.url });

		apps.push(app);

		const response = await fetch(`${app.baseUrl}/health`);

		expect(response.status).toBe(200);
		const body = (await response.json()) as { status?: string };

		expect(body.status ?? 'ok').toBeTruthy();
	});

	test('exposes container-resolved dependencies for unit-style route tests', async () => {
		const app = await createTestApp({ databaseUrl: database.url });

		apps.push(app);

		expect(app.dependencies.container.resolve(CORE_CACHE_TOKEN)).toBeDefined();
		expect(app.routes['/health']).toBeDefined();
	});

	test('default HTTP metadata is an anonymous single-tenant identity', async () => {
		const app = await createTestApp({ databaseUrl: database.url });

		apps.push(app);

		const options =
			app.dependencies.container.resolve<HttpPersistenceOptions>(HTTP_PERSISTENCE_OPTIONS);

		expect(options.tenancy).toBe('none');
		const lookup = options.metadata({} as ExecutionPersistence);

		expect(await lookup.authenticate(new Request('http://test.local/'))).toEqual({
			status: 'absent',
			user: null,
			credentialSource: null,
		});
		expect(await lookup.memberships({ id: 1 } as never)).toEqual([]);
		expect(await lookup.userTenantId(42)).toBe(1);
		expect(await lookup.tenant(7)).toEqual({ id: 7, slug: 'test' });
	});
});
