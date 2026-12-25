import { expect, test } from 'bun:test';

import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';

import { authFixtureOutcome } from '../helpers/authOutcome';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { restoreEnvVar } from '../helpers/restoreEnv';

async function withMode(mode: string, callback: () => Promise<void>) {
	const app = process.env.APP_ENV,
		flag = process.env.AUTH_DEV_HEADERS;

	Object.assign(process.env, { APP_ENV: mode, AUTH_DEV_HEADERS: 'true' });
	try {
		await callback();
	} finally {
		restoreEnvVar('APP_ENV', app);
		restoreEnvVar('AUTH_DEV_HEADERS', flag);
	}
}

test('a GuestGuard reports the guest credential source', () =>
	withMode('local', async () => {
		const auth = new AuthManager(new GuestGuard(guestGuardOptions()));

		const headers = new Headers({
			'x-authenticated-user-id': '42',
			'x-authenticated-user-role': 'member',
		});

		const resolved = await auth.resolveWithSource(
			new Request('https://app.example.test/', { headers }),
		);

		expect(resolved.user?.id).toBe('42');
		expect(resolved.credentialSource).toBe('guest');
		headers.set('authorization', 'Bearer explicit-proof');
		expect(await auth.resolve(new Request('https://app.example.test/', { headers }))).toBeNull();
	}));

for (const [name, scheme, source] of [
	['web', '', 'session'],
	['api', 'Bearer valid-guard-proof', 'bearer'],
	['basic', `Basic ${btoa('member:password')}`, 'basic'],
] as const) {
	test(`custom persisted ${name} guard retains ${source} source classification`, () =>
		withMode('local', async () => {
			const auth = new AuthManager({
				schemes: [scheme?.split(' ')[0]?.toLowerCase() ?? ''],
				authenticate: () =>
					authFixtureOutcome({ isActive: true, authVersion: 0, id: 7, role: 'member' }, source),
			});

			const resolved = await auth.resolveWithSource(
				new Request('https://app.example.test/', {
					headers: scheme ? { authorization: scheme } : {},
				}),
			);

			expect(resolved).toEqual({
				user: { isActive: true, authVersion: 0, id: 7, role: 'member' },
				credentialSource: source,
			});
		}));
}

for (const mode of ['production', 'staging']) {
	test(`named GuestGuard refuses ${mode} even when dev headers are enabled`, () =>
		withMode(mode, async () => {
			const auth = new AuthManager(new GuestGuard(guestGuardOptions()));

			expect(
				await auth.resolveWithSource(
					new Request('https://app.example.test/', {
						headers: { 'x-authenticated-user-id': '42' },
					}),
				),
			).toEqual({ user: null, credentialSource: null });
		}));
}
