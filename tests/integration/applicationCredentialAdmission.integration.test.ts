import { expect, mock, test } from 'bun:test';

import { SQL } from 'bun';

import { defineRoutes, get } from '#bootstrap/routes';
import { hashPassword } from '#core/auth/password';
import { runWithRequestMeta } from '#core/http/requestMetaContext';

import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { createAccountTables, defineTestApplication } from '../helpers/definedApplication';
import { User } from '../helpers/definedUser';
import { routeHandler } from '../helpers/routeHandler';

test('Basic sign-in is limited per account and address, then per account, on every address', async () => {
	const business = mock(() => new Response('Must not run.'));

	const authWarnings = mock((_message: string, _context?: Record<string, unknown>) => {});

	const fixture = await defineTestApplication(
		{
			auth: defineAuth({ model: User, guards: ['api'], mfa: false }),
			logging: { authEvents: { info: () => {}, warn: authWarnings } },
			routes: { api: defineRoutes({ basic: get('/basic', business, { auth: 'required' }) }) },
		},
		'credential_admission',
	);

	const owner = new SQL(fixture.database.url);

	try {
		await createAccountTables(owner);
		await owner.unsafe(
			"INSERT INTO users (name, email, email_lookup, password, tenant_id) VALUES ('Member', $1, $1, $2, 1)",
			['member@example.test', await hashPassword('Correct!Password1')],
		);

		const boot = await fixture.app.boot({
			mode: 'http',
			environment: {
				...fixture.environment,
				APP_ENV: 'test',
				AUTH_BASIC_ENABLED: 'true',
				LOGIN_RATE_LIMIT_PER_WINDOW: '1',
				LOGIN_RATE_LIMIT_WINDOW_SECONDS: '43',
			},
			server: { port: 0, native: { hostname: '127.0.0.1' } },
		});

		try {
			const route = routeHandler(boot.routes, '/api/v1/basic');

			const signIn = (address: string, account = 'member@example.test') =>
				runWithRequestMeta({ ipAddress: address, userAgent: null }, async () =>
					route(
						new Request('https://api.test/api/v1/basic', {
							headers: {
								authorization: `Basic ${btoa(`${account}:password`)}`,
								accept: 'application/json',
							},
						}),
					),
				);

			expect((await signIn('203.0.113.81')).status).toBe(401);
			expect((await signIn('203.0.113.81')).status).toBe(429);

			// The account's owner on another address can still sign in.
			for (const suffix of [82, 83, 84, 85]) {
				expect((await signIn(`203.0.113.${suffix}`)).status).toBe(401);
			}

			// Attempts spread over many addresses reach the ceiling the account itself has.
			const denied = await signIn('203.0.113.86');

			expect(denied.status).toBe(429);
			expect(Number(denied.headers.get('retry-after'))).toBeWithin(1, 44);
			expect(await denied.json()).toEqual({
				error: 'Too many attempts. Try again later.',
				code: 'too_many_requests',
			});
			expect((await signIn('203.0.113.83', 'other@example.test')).status).toBe(401);
			expect(business).not.toHaveBeenCalled();
			expect(authWarnings.mock.calls.map(([, event]) => event)).toEqual(
				[
					'denied',
					'rate-limited',
					'denied',
					'denied',
					'denied',
					'denied',
					'rate-limited',
					'denied',
				].map((outcome) => ({ event: 'auth.login', outcome, mechanism: 'basic' })),
			);
		} finally {
			expect((await boot.application.stop({ reason: 'TEST_DONE' })).successful).toBe(true);
		}
	} finally {
		await owner.close();
		await fixture.cleanup();
	}
});
