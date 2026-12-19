import { describe, expect, test } from 'bun:test';

import { HttpError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';
import { currentTenant, type TenantContext } from '@getstrata/core/tenant/tenantContext';
import {
	auditChecksum,
	createTenantMiddleware,
	DEFAULT_TENANT,
	resolveTenantForRequest,
	type TenantMiddlewareOptions,
} from '@getstrata/core/tenant/tenantMiddleware';

function options(overrides: Partial<TenantMiddlewareOptions> = {}): TenantMiddlewareOptions {
	return {
		auth: { user: null, credentialSource: null },
		config: { enabled: true, production: false, allowDevHeaders: false },
		resolveTenant: async (id) => (id === 1 ? DEFAULT_TENANT : null),
		userTenantId: async () => 1,
		...overrides,
	};
}

async function run(
	configuration: TenantMiddlewareOptions,
	headers: Record<string, string> = {},
	path = '/tasks',
): Promise<{ tenant: TenantContext | null; response: Response }> {
	let tenant: TenantContext | null = null;

	const request = new Request(`http://example.test${path}`, { headers });

	let response: Response;

	try {
		response = await createTenantMiddleware(configuration)(request, async () => {
			tenant = currentTenant();

			return Response.json({ ok: true });
		});
	} catch (error) {
		if (!(error instanceof HttpError)) {
			throw error;
		}

		response = errorResponse(error);
	}

	return { tenant, response };
}

test('a public host whose configured tenant vanished is denied before the handler', async () => {
	const config = options();

	await expect(
		resolveTenantForRequest(
			new Request('http://example.test'),
			config,
			config.resolveTenant,
			async () => 8,
		),
	).rejects.toThrow('Tenant not found.');
	expect(currentTenant()).toBeNull();
});

test('an explicit development tenant with no record is denied without a default workspace lookup', async () => {
	const seen: number[] = [];

	const configuration = options({
		config: { enabled: true, production: false, allowDevHeaders: true },
		resolveTenant: async (id) => {
			seen.push(id);

			return id === DEFAULT_TENANT.id ? DEFAULT_TENANT : null;
		},
	});

	await expect(
		resolveTenantForRequest(
			new Request('http://example.test/tasks', { headers: { 'x-tenant-id': '7' } }),
			configuration,
			configuration.resolveTenant,
		),
	).rejects.toMatchObject({ status: 403, message: 'Tenant not found.' });
	expect(seen).toEqual([7]);
	expect(currentTenant()).toBeNull();
});

describe('explicit tenant metadata admission', () => {
	test('default tenant contains only identity and anonymous headers cannot change it', async () => {
		expect(DEFAULT_TENANT).toEqual({ id: 1, slug: 'default' });
		const result = await run(options(), { 'x-tenant-id': '999', 'x-tenant-plan': 'paid' });

		expect(result.tenant).toEqual(DEFAULT_TENANT);
		expect(result.response.status).toBe(200);
		expect(result.response.headers.get('x-tenant-id')).toBeNull();
		expect(currentTenant()).toBeNull();
	});
	test('loads trusted metadata only for selected identity and rejects resolver identity changes', async () => {
		const selected: number[] = [];

		const result = await run(
			options({
				resolveTenant: async (id) => {
					selected.push(id);

					return { id, slug: 'custom', metadata: { entitlement: 'campus' } };
				},
			}),
			{ 'x-tenant-id': '999', 'x-entitlement': 'other' },
		);

		expect(selected).toEqual([1]);
		expect(result.tenant).toEqual({ id: 1, slug: 'custom', metadata: { entitlement: 'campus' } });
		await expect(
			run(options({ resolveTenant: async () => ({ id: 999, slug: 'wrong' }) })),
		).rejects.toThrow('different tenant identity');
	});
	test('disabled tenancy supplies default identity without database lookups', async () => {
		const configuration = options({
			config: { enabled: false, production: false, allowDevHeaders: false },
			resolveTenant: async () => {
				throw new Error('must not query');
			},
			userTenantId: async () => {
				throw new Error('must not query');
			},
		});

		const result = await run(configuration, { 'x-tenant-id': '999' });

		expect(result.response.status).toBe(200);
		expect(result.tenant).toEqual(DEFAULT_TENANT);
	});
	test('SCIM pathname alone does not bypass ordinary tenant admission', async () => {
		const result = await run(options({ resolveTenant: async () => null }), {}, '/scim/v2/Users');

		expect(result.response.status).toBe(403);
		expect(result.tenant).toBeNull();
	});
	for (const role of ['member', 'admin'] as const) {
		test(`${role} uses established account tenant without a header`, async () => {
			const lookedUp: number[] = [];

			const result = await run(
				options({
					auth: {
						user: { isActive: true, authVersion: 0, id: 42, role },
						credentialSource: 'bearer',
					},
					userTenantId: async (id) => {
						lookedUp.push(id);

						return 7;
					},
					resolveTenant: async (id) => ({ id, slug: 'account' }),
				}),
			);

			expect(lookedUp).toEqual([42]);
			expect(result.response.status).toBe(200);
			expect(result.tenant?.id).toBe(7);
		});
		test(`${role} missing account tenant is denied instead of selecting a different tenant`, async () => {
			const result = await run(
				options({
					auth: {
						user: { isActive: true, authVersion: 0, id: 42, role },
						credentialSource: 'session',
					},
					userTenantId: async () => 99999,
				}),
			);

			expect(result.response.status).toBe(403);
			expect(result.tenant).toBeNull();
		});
	}

	test('member mismatched headers return a private denial before handler', async () => {
		const result = await run(
			options({
				auth: {
					user: { isActive: true, authVersion: 0, id: 2, role: 'member' },
					credentialSource: 'bearer',
				},
			}),
			{ 'x-tenant-id': '999' },
		);

		expect(result.tenant).toBeNull();
		expect(result.response.status).toBe(403);
		expect(result.response.headers.get('cache-control')).toBe('no-store');
		expect(await result.response.json()).toEqual({
			error: 'Tenant header does not match your account.',
		});
	});
	test('platform administrators cannot use a header to select another account tenant', async () => {
		const resolutions: number[] = [];

		const configuration = options({
			auth: {
				user: { isActive: true, authVersion: 0, id: 1, role: 'admin' },
				credentialSource: 'bearer',
			},
			config: { enabled: true, production: true, allowDevHeaders: false },
			resolveTenant: async (id) => {
				resolutions.push(id);

				return id === 999 ? null : { id, slug: 'selected' };
			},
		});

		for (const header of ['7', '999']) {
			const denied = await run(configuration, { 'x-tenant-id': header });

			expect(denied.response.status).toBe(403);
			expect(denied.tenant).toBeNull();
		}

		expect(resolutions).toEqual([]);
		expect((await run(configuration, { 'x-tenant-id': '1' })).tenant?.id).toBe(1);
		expect(resolutions).toEqual([1]);
	});
	test('explicit development headers require an existing tenant', async () => {
		const configuration = options({
			config: { enabled: true, production: false, allowDevHeaders: true },
			resolveTenant: async (id) => (id === 7 ? { id, slug: 'dev' } : null),
		});

		expect((await run(configuration, { 'x-tenant-id': '7' })).tenant?.id).toBe(7);
		expect((await run(configuration, { 'x-tenant-id': '999' })).response.status).toBe(403);
	});
	test('a malformed development header is refused with 400 instead of selecting the default tenant', async () => {
		const resolutions: number[] = [];

		const configuration = options({
			config: { enabled: true, production: false, allowDevHeaders: true },
			resolveTenant: async (id) => {
				resolutions.push(id);

				return { id, slug: `tenant-${id}` };
			},
		});

		for (const header of [
			'2abc',
			'-1',
			'0',
			'2,3',
			'1e1',
			'02',
			'0x2',
			'2.0',
			'99999999999999999999',
		]) {
			const refused = await run(configuration, { 'x-tenant-id': header });

			expect(refused.response.status, header).toBe(400);
			expect(await refused.response.json()).toEqual({
				error: 'Invalid x-tenant-id header. Expected a positive integer tenant ID.',
			});
			expect(refused.tenant).toBeNull();
		}

		expect(resolutions).toEqual([]);
		expect((await run(configuration, { 'x-tenant-id': ' 2 ' })).tenant?.id).toBe(2);
		expect((await run(configuration, { 'x-tenant-id': '' })).tenant?.id).toBe(1);
		expect((await run(configuration)).tenant?.id).toBe(1);
	});
	test('an account holder sending a malformed header is refused, not silently admitted', async () => {
		const configuration = options({
			auth: {
				user: { isActive: true, authVersion: 0, id: 2, role: 'member' },
				credentialSource: 'bearer',
			},
		});

		expect((await run(configuration, { 'x-tenant-id': '1abc' })).response.status).toBe(400);
		expect((await run(configuration, { 'x-tenant-id': '1' })).tenant?.id).toBe(1);
	});
	test('a header that is not consulted is not validated', async () => {
		// Development headers off: the guest's header is ignored, as documented.
		expect((await run(options(), { 'x-tenant-id': '2abc' })).tenant?.id).toBe(1);
	});
	test('guest guard identifiers are never queried as persisted accounts', async () => {
		const result = await run(
			options({
				auth: {
					user: { isActive: true, authVersion: 0, id: 777, role: 'member' },
					credentialSource: 'guest',
				},
				userTenantId: async () => {
					throw new Error('must not query');
				},
			}),
		);

		expect(result.tenant).toEqual(DEFAULT_TENANT);
	});
	test('invalid principal ids never trigger a database lookup or establish a tenant', async () => {
		for (const id of ['invalid', '01', '1.5', '12x', 0, Number.MAX_SAFE_INTEGER + 1]) {
			const result = await run(
				options({
					auth: {
						user: { isActive: true, authVersion: 0, id, role: 'member' },
						credentialSource: 'bearer',
					},
					userTenantId: async () => {
						throw new Error('must not query');
					},
					resolveTenant: async () => {
						throw new Error('must not select a guest tenant');
					},
				}),
			);

			expect(result.response.status).toBe(403);
			expect(result.tenant).toBeNull();
		}
	});
	test('audit checksum is a stable SHA256 digest', () => {
		expect(auditChecksum({ action: 'login' })).toMatch(/^[a-f0-9]{64}$/);
		expect(auditChecksum({ action: 'login' })).toBe(auditChecksum({ action: 'login' }));
	});
	test('non-http handler errors propagate to the outer response boundary', async () => {
		await expect(
			createTenantMiddleware(options())(new Request('http://example.test'), async () => {
				throw new Error('handler failed');
			}),
		).rejects.toThrow('handler failed');
	});
});

for (const selected of ['member', 'admin', 'admin-header', 'anonymous-default'] as const) {
	test(`direct tenant resolution refuses missing ${selected} identity without fallback or consumer admission`, async () => {
		const accountLookups: number[] = [];

		const resolutions: number[] = [];

		let consumers = 0;

		const configuration = options({
			auth:
				selected === 'anonymous-default'
					? { user: null, credentialSource: null }
					: {
							user: {
								isActive: true,
								authVersion: 0,
								id: 42,
								role: selected === 'member' ? 'member' : 'admin',
							},
							credentialSource: 'session',
						},
			userTenantId: async (id) => {
				accountLookups.push(id);

				return 7;
			},
		});

		const request = new Request('http://example.test/tasks', {
			headers: selected === 'admin-header' ? { 'x-tenant-id': '7' } : {},
		});

		await expect(
			resolveTenantForRequest(request, configuration, async (id) => {
				resolutions.push(id);

				return null;
			}).then((tenant) => {
				consumers++;

				return tenant;
			}),
		).rejects.toThrow(
			selected === 'anonymous-default'
				? 'Default workspace is unavailable. Run bun strata migrate locally or bun strata migrate --test for the test database.'
				: 'Tenant not found.',
		);
		expect(resolutions).toEqual([selected === 'anonymous-default' ? 1 : 7]);
		expect(accountLookups).toEqual(selected === 'anonymous-default' ? [] : [42]);
		expect(consumers).toBe(0);
		expect(currentTenant()).toBeNull();
	});
}
