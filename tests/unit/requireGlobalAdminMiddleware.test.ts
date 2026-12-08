import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';

import { type AuthUser, runWithAuthUser } from '@getstrata/core/auth/authContext';
import { createRequireGlobalAdminMiddleware } from '@getstrata/core/http/requireGlobalAdminMiddleware';

const log = spyOn(console, 'log').mockImplementation(() => {});

afterEach(() => {
	log.mockClear();
});

afterAll(() => {
	log.mockRestore();
});

const request = new Request('http://example.test/admin/tenants?page=2');

describe('createRequireGlobalAdminMiddleware', () => {
	test('admits platform admins', async () => {
		const middleware = createRequireGlobalAdminMiddleware();

		const response = await runWithAuthUser({ id: 1, role: 'admin', abilities: ['*'] }, () =>
			middleware(request, async () => new Response('admin area')),
		);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('admin area');
		expect(log).not.toHaveBeenCalled();
	});

	const cases: [string, AuthUser | null][] = [
		['guests', null],
		['members', { id: 2, role: 'member', abilities: ['read'] }],
	];

	for (const [label, user] of cases) {
		test(`rejects ${label} with 403 and logs a security event`, async () => {
			const middleware = createRequireGlobalAdminMiddleware();

			let admitted = false;

			const handle = () =>
				middleware(request, async () => {
					admitted = true;

					return new Response('admin area');
				});

			const response = await (user ? runWithAuthUser(user, handle) : handle());

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ error: 'Platform admin access required.' });
			expect(admitted).toBe(false);
			expect(log).toHaveBeenCalledTimes(1);
			expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
				level: 'security',
				event: 'privilege_escalation_blocked',
				required_role: 'platform_admin',
				path: '/admin/tenants',
				user_id: user?.id ?? null,
			});
		});
	}
});
