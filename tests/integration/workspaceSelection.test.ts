import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { AuthManager, GuestGuard } from '#core/auth/guard';
import { CORE_AUTH_TOKEN, CORE_WORKSPACE_SELECTION_TOKEN } from '#core/contracts/serviceTokens';
import { HttpError } from '#core/errors/http';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import { errorResponse } from '#core/http/response';
import { isProductionEnv } from '#core/runtime/appEnv';
import { normalizeWorkspaceHostname } from '#core/workspace/publicWorkspaceHost';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { ServiceContainer } from '../../src/core/contracts/container';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import {
	hostWorkspaceMiddleware,
	type HostWorkspaceOptions,
} from '../helpers/hostWorkspaceMiddleware';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { serve } from '../helpers/openServer';
import { restoreEnvVar } from '../helpers/restoreEnv';
import { createMockDependencies } from '../unit/testHelpers';

/** Test composition supplies trusted metadata/config; the tested selector stays unchanged. */
function fixtureWorkspaceMiddleware(overrides: Partial<HostWorkspaceOptions> = {}) {
	const middleware = hostWorkspaceMiddleware({
		production: isProductionEnv(process.env),
		allowDevHeaders: process.env.WORKSPACE_DEV_HEADERS === 'true',
		resolveWorkspace: async (id) => (id === 1 ? { id, slug: 'default' } : null),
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

describe('selection of a public workspace', () => {
	const names = ['APP_ENV', 'WORKSPACE_DEV_HEADERS'] as const;

	let previous: Array<string | undefined>;

	beforeEach(() => {
		previous = names.map((name) => process.env[name]);
		process.env.APP_ENV = 'production';
		process.env.WORKSPACE_DEV_HEADERS = 'false';
	});
	afterEach(() =>
		names.forEach((name, index) => {
			restoreEnvVar(name, previous[index]);
		}),
	);

	const middleware = () =>
		fixtureWorkspaceMiddleware({
			workspaceSelection: {
				resolveWorkspaceId: async (host) =>
					host === 'catalog.example' ? 7 : host === 'other.example' ? 8 : null,
			},
			resolveWorkspace: async (id) => ({ id, slug: `workspace-${id}` }),
		});

	function request(host = 'catalog.example', headers: Record<string, string> = {}) {
		return new Request('https://internal.example/catalog', { headers: { host, ...headers } });
	}

	/** `forwardedHostTrusted` is what the web server records for a listed proxy under TRUST_FORWARDED_HOST. */
	async function run(req: Request, forwardedHostTrusted?: boolean) {
		return runWithRequestMeta(
			{ ipAddress: '203.0.113.99', forwardedHostTrusted, userAgent: null },
			() => middleware()(req, async () => Response.json({ workspace: currentWorkspace()?.id })),
		);
	}

	test('normalizes authority case, ports, terminal dots and IDNA consistently', () => {
		expect(normalizeWorkspaceHostname('CATALOG.Example.:443')).toBe('catalog.example');
		expect(normalizeWorkspaceHostname('bücher.example')).toBe('xn--bcher-kva.example');
		expect(normalizeWorkspaceHostname('[::1]:8080')).toBe('[::1]');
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
			expect(() => normalizeWorkspaceHostname(host)).toThrow('Invalid workspace hostname');
		}
	});
	test('resolves approved hosts and ignores guest workspace/header metadata', async () => {
		const response = await run(
			request('CATALOG.Example.:443', { 'x-workspace-id': '8', 'x-workspace-plan': 'paid' }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ workspace: 7 });
		expect(currentWorkspace()).toBeNull();
		expect((await run(new Request('https://catalog.example/catalog'))).status).toBe(200);
	});
	test('unknown hosts and absent production resolver fail before the handler', async () => {
		expect((await run(request('unknown.example', { 'x-workspace-id': '7' }))).status).toBe(403);
		process.env.WORKSPACE_DEV_HEADERS = 'true';
		const response = await fixtureWorkspaceMiddleware({
			resolveWorkspace: async (id) => ({ id, slug: 'x' }),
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
		for (const trusted of [false, true]) {
			await withIsolatedPostgres(async (database) => {
				const persistence = await createNativePersistenceApplication({
					main: isolatedConnection(database),
				});

				try {
					const container = new ServiceContainer();

					container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
					container.set(CORE_WORKSPACE_SELECTION_TOKEN, {
						resolveWorkspaceId: async (host) =>
							host === 'catalog.example' ? 7 : host === 'other.example' ? 8 : null,
					});
					const kernel = createHttpKernel(
						createMockDependencies(
							container,
							undefined,
							undefined,
							createPersistenceInvocation(persistence.application),
							{
								workspaces: true,
								production: true,
								allowWorkspaceDevHeaders: false,
								features: {
									sessionEnabled: false,
									etagEnabled: false,
									emailVerificationRequired: false,
									viewsEnabled: true,
								},
								workspaceSelection: container.resolve(CORE_WORKSPACE_SELECTION_TOKEN),
								metadata: () => ({
									authenticate: (request) =>
										container.resolve(CORE_AUTH_TOKEN).authenticate(request),
									memberships: async () => [],
									workspaceAbilities: () => [],
									workspace: async (id) => ({ id, slug: `workspace-${id}` }),
								}),
							},
						),
					);

					const handler = async () => Response.json({ workspace: currentWorkspace()?.id });

					const server = serve({
						port: 0,
						env: {
							...process.env,
							TRUSTED_PROXIES: '127.0.0.1,::1',
							TRUST_FORWARDED_HOST: String(trusted),
						},
						hostname: '127.0.0.1',
						routes: {
							'/catalog': {
								GET: kernel.route(handler),
							},
							'/web': {
								GET: kernel.route(handler, {
									surface: 'web',
								}),
							},
							'/private': {
								GET: kernel.route(handler, { auth: 'required' }),
							},
							'/client': {
								GET: kernel.route(async () =>
									Response.json({ ipAddress: currentRequestMeta().ipAddress }),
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
									'x-workspace-id': '999',
								},
							});

							expect(response.status).toBe(200);
							expect(await response.json()).toEqual({ workspace: trusted ? 8 : 7 });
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
					}
				} finally {
					await persistence.close();
				}
			}, 'workspace_selection');
		}
	});
	test('a mapped identity must exist and resolver errors never select a default workspace', async () => {
		const missing = fixtureWorkspaceMiddleware({
			workspaceSelection: { resolveWorkspaceId: async () => 7 },
			resolveWorkspace: async () => null,
		});

		expect((await missing(request(), async () => new Response('unsafe'))).status).toBe(403);
		const invalid = fixtureWorkspaceMiddleware({
			workspaceSelection: { resolveWorkspaceId: async () => -1 },
		});

		await expect(invalid(request(), async () => new Response('unsafe'))).rejects.toThrow(
			'invalid identity',
		);
		const failure = fixtureWorkspaceMiddleware({
			workspaceSelection: {
				resolveWorkspaceId: async () => {
					throw new Error('directory unavailable');
				},
			},
		});

		await expect(failure(request(), async () => new Response('unsafe'))).rejects.toThrow(
			'directory unavailable',
		);
	});
	test('only WORKSPACE_DEV_HEADERS=true enables development header selection', async () => {
		process.env.APP_ENV = 'local';
		let local = fixtureWorkspaceMiddleware({
			resolveWorkspace: async (id) => ({ id, slug: 'local' }),
		});

		const execute = () =>
			local(request('catalog.example', { 'x-workspace-id': '8' }), async () =>
				Response.json({ workspace: currentWorkspace()?.id }),
			);

		expect(await (await execute()).json()).toEqual({ workspace: 1 });
		process.env.WORKSPACE_DEV_HEADERS = 'true';
		expect(await (await execute()).json()).toEqual({ workspace: 1 });
		local = fixtureWorkspaceMiddleware({ resolveWorkspace: async (id) => ({ id, slug: 'local' }) });
		expect(await (await execute()).json()).toEqual({ workspace: 8 });
		process.env.WORKSPACE_DEV_HEADERS = '1';
		expect(await (await execute()).json()).toEqual({ workspace: 8 });
		local = fixtureWorkspaceMiddleware({ resolveWorkspace: async (id) => ({ id, slug: 'local' }) });
		expect(await (await execute()).json()).toEqual({ workspace: 1 });
	});
});
