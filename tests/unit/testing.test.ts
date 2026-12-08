import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { CORE_CACHE_TOKEN } from '@getstrata/bootstrap/config';
import { HTTP_PERSISTENCE_OPTIONS } from '@getstrata/bootstrap/httpPersistence';
import type {
	ExecutionPersistence,
	HttpPersistenceOptions,
} from '@getstrata/bootstrap/persistenceContracts';

import { createTestApp } from '../../src/testing/createTestApp';
import { pinSeededIntegrationEnv } from '../helpers/integrationEnv';

describe('createTestApp', () => {
	const apps: Array<Awaited<ReturnType<typeof createTestApp>>> = [];

	beforeAll(() => {
		pinSeededIntegrationEnv();
	});

	afterAll(async () => {
		for (const app of apps) {
			await app.stop();
		}
	});

	test('starts a test server with health routes', async () => {
		const app = await createTestApp();

		apps.push(app);

		const response = await fetch(`${app.baseUrl}/health`);

		expect(response.status).toBe(200);
		const body = (await response.json()) as { status?: string };

		expect(body.status ?? 'ok').toBeTruthy();
	});

	test('exposes container-resolved dependencies for unit-style route tests', async () => {
		const app = await createTestApp();

		apps.push(app);

		expect(app.dependencies.container.resolve(CORE_CACHE_TOKEN)).toBeDefined();
		expect(app.routes['/health']).toBeDefined();
	});

	test('default HTTP metadata is an anonymous single-tenant identity', async () => {
		const app = await createTestApp();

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
