import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { createWebServer } from '@getstrata/bootstrap/web/server';
import {
	currentAuthUser,
	currentCredentialSource,
	runWithAuthUser,
} from '@getstrata/core/auth/authContext';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import {
	CORE_AUTH_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	CORE_TENANT_RESOLVER_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';
import { HttpError } from '@getstrata/core/errors/http';
import { currentRequestMeta, runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { errorResponse } from '@getstrata/core/http/response';
import { withMiddleware } from '@getstrata/core/http/routeMiddleware';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import { currentTenant } from '@getstrata/core/tenant/tenantContext';
import {
	createTenantMiddleware,
	normalizeTenantHostname,
	type TenantMiddlewareOptions,
} from '@getstrata/core/tenant/tenantMiddleware';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { ServiceContainer } from '../../src/core/contracts/container';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies } from '../unit/testHelpers';

/** Test composition supplies trusted metadata/config; the tested selector stays unchanged. */
function fixtureTenantMiddleware(overrides: Partial<TenantMiddlewareOptions> = {}) {
	const middleware = createTenantMiddleware({
		auth: { user: currentAuthUser(), credentialSource: currentCredentialSource() },
		config: {
			enabled: process.env.TENANCY_DRIVER !== 'none',
			production: isProductionEnv(),
			allowDevHeaders: process.env.TENANT_DEV_HEADERS === 'true',
		},
		resolveTenant: async (id) => (id === 1 ? { id, slug: 'default' } : null),
		userTenantId: async () => 1,
		...overrides,
	});

	return async (request: Request, next: () => Promise<Response>) => {
		try {
			return await middleware(request, next);
		} catch (error) {
			if (!(error instanceof HttpError)) {
				throw error;
			}

			return errorResponse(error);
		}
	};
}

describe('trusted public tenancy', () => {
	const names = [
		'APP_ENV',
		'TENANCY_DRIVER',
		'TENANT_DEV_HEADERS',
		'FEATURE_PUBLIC_READS',
	] as const;

	let previous: Array<string | undefined>;

	beforeEach(() => {
		previous = names.map((name) => process.env[name]);
		process.env.APP_ENV = 'production';
		process.env.TENANCY_DRIVER = 'rls';
		process.env.TENANT_DEV_HEADERS = 'false';
		process.env.FEATURE_PUBLIC_READS = 'true';
	});
	afterEach(() =>
		names.forEach((name, index) => {
			restoreEnvVar(name, previous[index]);
		}),
	);

	const middleware = () =>
		fixtureTenantMiddleware({
			publicTenancy: {
				resolveTenantId: async (host) =>
					host === 'catalog.example' ? 7 : host === 'other.example' ? 8 : null,
			},
			resolveTenant: async (id) => ({ id, slug: `tenant-${id}` }),
		});

	function request(host = 'catalog.example', headers: Record<string, string> = {}) {
		return new Request('https://internal.example/catalog', { headers: { host, ...headers } });
	}

	/** `forwardedHostTrusted` is what the web server records for a listed proxy under TRUST_FORWARDED_HOST. */
	async function run(req: Request, forwardedHostTrusted?: boolean) {
		return runWithRequestMeta(
			{ ipAddress: '203.0.113.99', forwardedHostTrusted, userAgent: null },
			() => middleware()(req, async () => Response.json({ tenant: currentTenant()?.id })),
		);
	}

	test('normalizes authority case, ports, terminal dots and IDNA consistently', () => {
		expect(normalizeTenantHostname('CATALOG.Example.:443')).toBe('catalog.example');
		expect(normalizeTenantHostname('bücher.example')).toBe('xn--bcher-kva.example');
		expect(normalizeTenantHostname('[::1]:8080')).toBe('[::1]');
		for (const host of [
			'',
			'a.example,b.example',
			'user@a.example',
			'a.example/path',
			'a.example\\path',
			'a..example',
			' a.example',
			'a.example:bad',
			'a.example#x',
			'a.example%2f.evil',
			`${'a'.repeat(64)}.example`,
			'a'.repeat(254),
		]) {
			expect(() => normalizeTenantHostname(host)).toThrow('Invalid tenant hostname');
		}
	});
	test('resolves approved hosts and ignores guest tenant/header metadata', async () => {
		const response = await run(
			request('CATALOG.Example.:443', { 'x-tenant-id': '8', 'x-tenant-plan': 'paid' }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ tenant: 7 });
		expect(currentTenant()).toBeNull();
		expect((await run(new Request('https://catalog.example/catalog'))).status).toBe(200);
	});
	test('host validation also applies to authenticated requests without replacing account tenancy', async () => {
		await runWithAuthUser({ isActive: true, authVersion: 0, id: 1, role: 'admin' }, async () => {
			expect((await run(request('unknown.example'))).status).toBe(403);
			const valid = await run(request('catalog.example'));

			expect(valid.status).toBe(200);
			expect(await valid.json()).toEqual({ tenant: 1 });
		});
	});
	test('unknown hosts and absent production resolver fail before the handler', async () => {
		expect((await run(request('unknown.example', { 'x-tenant-id': '7' }))).status).toBe(403);
		process.env.TENANT_DEV_HEADERS = 'true';
		const response = await fixtureTenantMiddleware({
			resolveTenant: async (id) => ({ id, slug: 'x' }),
		})(request(), async () => new Response('unsafe'));

		expect(response.status).toBe(403);
	});
	test('forwarded hosts are used only from a trusted proxy peer', async () => {
		const req = request('unknown.example', {
			'x-forwarded-host': 'catalog.example',
			'x-forwarded-for': '127.0.0.1',
		});

		expect((await run(req, false)).status).toBe(403);
		expect((await run(req)).status).toBe(403);
		expect((await run(req, true)).status).toBe(200);
		expect(
			(await run(request('catalog.example', { 'x-forwarded-host': 'other.example' }), false))
				.status,
		).toBe(200);
	});
	test('trusted proxy host lists/malformed authorities fail closed, without fallback', async () => {
		for (const host of ['catalog.example,other.example', '', 'catalog.example/path']) {
			expect(
				(await run(request('catalog.example', { 'x-forwarded-host': host }), true)).status,
			).toBe(403);
		}
	});
	test('native JSON/HTML public reads use socket trust and explicit admission; private reads stay protected', async () => {
		process.env.FEATURE_PUBLIC_READS = 'false';
		for (const trusted of [false, true]) {
			await withIsolatedPostgres(async (database) => {
				const persistence = await createNativePersistenceApplication({
					default: 'main',
					connections: { main: isolatedConnection(database) },
				});

				try {
					const container = new ServiceContainer();

					container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
					container.set(CORE_TENANT_RESOLVER_TOKEN, async (id) => ({ id, slug: `tenant-${id}` }));
					container.set(CORE_PUBLIC_TENANCY_TOKEN, {
						resolveTenantId: async (host) =>
							host === 'catalog.example' ? 7 : host === 'other.example' ? 8 : null,
					});
					const kernel = createHttpKernel(
						createMockDependencies(
							container,
							undefined,
							undefined,
							createPersistenceInvocation(persistence.application, 'main'),
							{
								tenancy: 'rls',
								production: true,
								allowTenantDevHeaders: false,
								features: {
									publicReadsEnabled: true,
									sessionEnabled: false,
									etagEnabled: false,
									emailVerificationRequired: false,
									viewsEnabled: true,
								},
								publicTenancy: container.resolve(CORE_PUBLIC_TENANCY_TOKEN),
								metadata: () => ({
									authenticate: (request) =>
										container.resolve(CORE_AUTH_TOKEN).authenticate(request),
									memberships: async () => [],
									userTenantId: async () => 1,
									tenant: container.resolve(CORE_TENANT_RESOLVER_TOKEN),
								}),
							},
						),
					);

					const handler = async () => Response.json({ tenant: currentTenant()?.id });

					const server = createWebServer({
						port: 0,
						env: {
							...process.env,
							TRUSTED_PROXIES: '127.0.0.1,::1',
							TRUST_FORWARDED_HOST: String(trusted),
						},
						native: { hostname: '127.0.0.1' },
						routes: {
							'/catalog': {
								GET: withMiddleware(...kernel.globalMiddleware())(
									kernel.route(handler, { auth: 'public-read' }),
								),
							},
							'/web': {
								GET: withMiddleware(...kernel.globalMiddleware('web'))(
									kernel.route(handler, {
										surface: 'web',
										auth: 'public-read',
									}),
								),
							},
							'/private': {
								GET: withMiddleware(...kernel.globalMiddleware())(
									kernel.route(handler, { auth: 'required' }),
								),
							},
							'/client': {
								GET: withMiddleware(...kernel.globalMiddleware())(
									kernel.route(
										async () => Response.json({ ipAddress: currentRequestMeta().ipAddress }),
										{ auth: 'public-read' },
									),
								),
							},
						},
					});

					try {
						for (const path of ['/catalog', '/web']) {
							const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
								headers: {
									host: 'catalog.example',
									'x-forwarded-host': 'other.example',
									'x-tenant-id': '999',
								},
							});

							expect(response.status).toBe(200);
							expect(await response.json()).toEqual({ tenant: trusted ? 8 : 7 });
						}

						expect(
							(
								await fetch(`http://127.0.0.1:${server.port}/catalog`, {
									headers: { host: 'unknown.example' },
								})
							).status,
						).toBe(403);
						// The address resolved at entry survives the kernel's middleware chain unchanged.
						const client = await fetch(`http://127.0.0.1:${server.port}/client`, {
							headers: { host: 'catalog.example', 'x-forwarded-for': '6.6.6.6, 203.0.113.9' },
						});

						expect(await client.json()).toEqual({ ipAddress: '203.0.113.9' });
						expect(
							(
								await fetch(`http://127.0.0.1:${server.port}/private`, {
									headers: { host: 'catalog.example' },
								})
							).status,
						).toBe(401);
					} finally {
						await server.stop(true);
						kernel.dispose();
					}
				} finally {
					await persistence.close();
				}
			}, 'public_tenancy');
		}
	});
	test('a mapped identity must exist and resolver errors never select a default tenant', async () => {
		const missing = fixtureTenantMiddleware({
			publicTenancy: { resolveTenantId: async () => 7 },
			resolveTenant: async () => null,
		});

		expect((await missing(request(), async () => new Response('unsafe'))).status).toBe(403);
		const invalid = fixtureTenantMiddleware({ publicTenancy: { resolveTenantId: async () => -1 } });

		await expect(invalid(request(), async () => new Response('unsafe'))).rejects.toThrow(
			'invalid identity',
		);
		const failure = fixtureTenantMiddleware({
			publicTenancy: {
				resolveTenantId: async () => {
					throw new Error('directory unavailable');
				},
			},
		});

		await expect(failure(request(), async () => new Response('unsafe'))).rejects.toThrow(
			'directory unavailable',
		);
	});
	test('public-read flags never enable development header selection', async () => {
		process.env.APP_ENV = 'local';
		let local = fixtureTenantMiddleware({ resolveTenant: async (id) => ({ id, slug: 'local' }) });

		const execute = () =>
			local(request('catalog.example', { 'x-tenant-id': '8' }), async () =>
				Response.json({ tenant: currentTenant()?.id }),
			);

		expect(await (await execute()).json()).toEqual({ tenant: 1 });
		process.env.TENANT_DEV_HEADERS = 'true';
		expect(await (await execute()).json()).toEqual({ tenant: 1 });
		local = fixtureTenantMiddleware({ resolveTenant: async (id) => ({ id, slug: 'local' }) });
		expect(await (await execute()).json()).toEqual({ tenant: 8 });
		process.env.TENANT_DEV_HEADERS = '1';
		expect(await (await execute()).json()).toEqual({ tenant: 8 });
		local = fixtureTenantMiddleware({ resolveTenant: async (id) => ({ id, slug: 'local' }) });
		expect(await (await execute()).json()).toEqual({ tenant: 1 });
	});
});
