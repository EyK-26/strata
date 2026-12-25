import { describe, expect, test } from 'bun:test';

import { HttpError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';
import { currentTenant, type TenantContext } from '@getstrata/core/tenant/tenantContext';
import {
	auditChecksum,
	DEFAULT_TENANT,
	resolveHostTenant,
} from '@getstrata/core/tenant/tenantMiddleware';

import { hostTenantMiddleware, type HostTenantOptions } from '../helpers/hostTenantMiddleware';

function options(overrides: Partial<HostTenantOptions> = {}): HostTenantOptions {
	return {
		production: false,
		allowDevHeaders: false,
		resolveTenant: async (id) => (id === 1 ? DEFAULT_TENANT : null),
		...overrides,
	};
}

async function run(
	configuration: HostTenantOptions,
	headers: Record<string, string> = {},
): Promise<{ tenant: TenantContext | null; response: Response }> {
	let tenant: TenantContext | null = null;

	const request = new Request('http://example.test/tasks', { headers });

	let response: Response;

	try {
		response = await hostTenantMiddleware(configuration)(request, async () => {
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
	const configuration = options();

	await expect(
		resolveHostTenant(
			new Request('http://example.test'),
			configuration,
			configuration.resolveTenant,
			async () => 8,
		),
	).rejects.toThrow('Tenant not found.');
	expect(currentTenant()).toBeNull();
});

test('a missing default workspace names the command that creates it', async () => {
	await expect(
		resolveHostTenant(new Request('http://example.test'), options(), async () => null),
	).rejects.toThrow(
		'Default workspace is unavailable. Run bun strata migrate locally or bun strata migrate --test for the test database.',
	);
});

test('production without a public host resolver selects no tenant', async () => {
	const resolutions: number[] = [];

	const result = await run(
		options({
			production: true,
			allowDevHeaders: true,
			resolveTenant: async (id) => {
				resolutions.push(id);

				return { id, slug: 'x' };
			},
		}),
		{ 'x-tenant-id': '7' },
	);

	expect(result.response.status).toBe(403);
	expect(result.tenant).toBeNull();
	expect(resolutions).toEqual([]);
});

describe('tenant selection by host and development header', () => {
	test('default tenant contains only identity and headers cannot change it', async () => {
		expect(DEFAULT_TENANT).toEqual({ id: 1, slug: 'default' });
		const result = await run(options(), { 'x-tenant-id': '999', 'x-tenant-plan': 'paid' });

		expect(result.tenant).toEqual(DEFAULT_TENANT);
		expect(result.response.status).toBe(200);
		expect(result.response.headers.get('x-tenant-id')).toBeNull();
		expect(currentTenant()).toBeNull();
	});
	test('an explicit development tenant with no record is denied without a default lookup', async () => {
		const seen: number[] = [];

		const result = await run(
			options({
				allowDevHeaders: true,
				resolveTenant: async (id) => {
					seen.push(id);

					return id === DEFAULT_TENANT.id ? DEFAULT_TENANT : null;
				},
			}),
			{ 'x-tenant-id': '7' },
		);

		expect(result.response.status).toBe(403);
		expect(await result.response.json()).toEqual({ code: 'forbidden', error: 'Tenant not found.' });
		expect(seen).toEqual([7]);
	});
	test('a malformed development header is refused with 400 instead of selecting the default tenant', async () => {
		const resolutions: number[] = [];

		const configuration = options({
			allowDevHeaders: true,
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
				code: 'bad_request',
				error: 'Invalid x-tenant-id header. Expected a positive integer tenant ID.',
			});
			expect(refused.tenant).toBeNull();
		}

		expect(resolutions).toEqual([]);
		expect((await run(configuration, { 'x-tenant-id': ' 2 ' })).tenant?.id).toBe(2);
		expect((await run(configuration, { 'x-tenant-id': '' })).tenant?.id).toBe(1);
		expect((await run(configuration)).tenant?.id).toBe(1);
	});
	test('a header that is not consulted is not validated', async () => {
		expect((await run(options(), { 'x-tenant-id': '2abc' })).tenant?.id).toBe(1);
	});
	for (const [mode, production, allowDevHeaders, host, status, tenant] of [
		['development without headers', false, false, undefined, 200, 1],
		['development with headers', false, true, undefined, 200, 999],
		['production without a host policy', true, true, undefined, 403, null],
		['production with an approved host', true, true, 'approved.example.test', 200, 7],
		['production with an unknown host', true, true, 'other.example.test', 403, null],
	] as const) {
		test(`${mode} selects ${tenant ?? 'no tenant'}`, async () => {
			const result = await run(
				options({
					production,
					allowDevHeaders,
					resolveTenant: async (id) => ({ id, slug: `tenant-${id}` }),
					...(host
						? {
								publicTenancy: {
									resolveTenantId: async () => (host === 'approved.example.test' ? 7 : null),
								},
							}
						: {}),
				}),
				{ 'x-tenant-id': '999', ...(host ? { host } : {}) },
			);

			expect(result.response.status).toBe(status);
			expect(result.tenant?.id ?? null).toBe(tenant);
		});
	}

	test('audit checksum is a stable SHA256 digest', () => {
		expect(auditChecksum({ action: 'login' })).toMatch(/^[a-f0-9]{64}$/);
		expect(auditChecksum({ action: 'login' })).toBe(auditChecksum({ action: 'login' }));
	});
	test('handler errors propagate to the outer response boundary', async () => {
		await expect(
			hostTenantMiddleware(options())(new Request('http://example.test'), async () => {
				throw new Error('handler failed');
			}),
		).rejects.toThrow('handler failed');
	});
});
