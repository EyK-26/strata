import { describe, expect, mock, test } from 'bun:test';

import { type AuthUser, runWithAuthUser } from '@getstrata/core/auth/authContext';
import { createRequireGlobalAdminMiddleware } from '@getstrata/core/http/requireGlobalAdminMiddleware';
import { AuthEvents } from '@getstrata/core/security/securityEvents';

const request = new Request('http://example.test/admin/tenants?page=2');

describe('createRequireGlobalAdminMiddleware', () => {
	test('admits platform admins', async () => {
		const warn = mock((_message: string, _context?: Record<string, unknown>) => {});

		const middleware = createRequireGlobalAdminMiddleware(new AuthEvents({ info: () => {}, warn }));

		const response = await runWithAuthUser(
			{ isActive: true, authVersion: 0, id: 1, role: 'admin', abilities: ['*'] },
			() => middleware(request, async () => new Response('admin area')),
		);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('admin area');
		expect(warn).not.toHaveBeenCalled();
	});

	const cases: [string, AuthUser | null][] = [
		['guests', null],
		['members', { isActive: true, authVersion: 0, id: 2, role: 'member', abilities: ['read'] }],
	];

	for (const [label, user] of cases) {
		test(`rejects ${label} with 403 and logs a security event`, async () => {
			const warn = mock((_message: string, _context?: Record<string, unknown>) => {});

			const middleware = createRequireGlobalAdminMiddleware(
				new AuthEvents({ info: () => {}, warn }),
			);

			let admitted = false;

			const handle = () =>
				middleware(request, async () => {
					admitted = true;

					return new Response('admin area');
				});

			const response = await (user ? runWithAuthUser(user, handle) : handle());

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({
				code: 'forbidden',
				error: 'Platform admin access required.',
			});
			expect(admitted).toBe(false);
			expect(warn.mock.calls).toEqual([
				['Security event', { event: 'privilege_escalation_blocked', outcome: 'denied' }],
			]);
		});
	}
});
