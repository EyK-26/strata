import { expect, test } from 'bun:test';

import { accountBrowserRoutes } from '../../../src/bootstrap/auth/accountBrowserRoutes';
import { CORE_CONFIG_TOKEN } from '../../../src/bootstrap/config';
import { ConfigStore, ServiceContainer } from '../../../src/bootstrap/contracts';
import { createHttpKernel } from '../../../src/bootstrap/httpKernel';
import { compileRouteMap } from '../../../src/bootstrap/routeCompiler';
import { getRouteInventory } from '../../../src/bootstrap/routePlan';
import { createInProcessHandler } from '../../../src/bootstrap/web/server';
import { createMockDependencies } from '../testHelpers';

const routes = [
	['GET', '/auth/saml'],
	['GET', '/auth/saml/metadata'],
	['POST', '/auth/saml/acs'],
	['GET', '/auth/github'],
	['GET', '/auth/github/callback'],
	['GET', '/auth/oidc'],
	['GET', '/auth/oidc/callback'],
] as const;

test.each(routes)('%s %s is under the request limit', async (method, path) => {
	const container = new ServiceContainer();

	container.set(CORE_CONFIG_TOKEN, new ConfigStore());
	const kernel = createHttpKernel(
		createMockDependencies(container, undefined, undefined, undefined, {
			responsePolicy: { rateLimitPerMinute: 1 },
		}),
	);

	const app = compileRouteMap(
		accountBrowserRoutes(
			kernel,
			{ flash: {}, config: {} } as never,
			{ github: true, oidc: true, saml: true } as never,
			{} as never,
		),
	);

	expect(
		getRouteInventory(app).find((route) => route.method === method && route.path === path)
			?.middleware,
	).toContain('throttle:api');

	const handle = createInProcessHandler({ routes: app, environment: {} });

	const send = () => handle(new Request(`http://127.0.0.1${path}`, { method }));

	try {
		expect((await send()).status).not.toBe(429);
		expect((await send()).status).toBe(429);
	} finally {
		await handle.drain();
		kernel.dispose();
	}
});
