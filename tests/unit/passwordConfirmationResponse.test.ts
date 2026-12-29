import { expect, test } from 'bun:test';

import { runWithAuthContext } from '#core/auth/authContext';
import {
	createPasswordConfirmCookie,
	passwordConfirmOptionsFromEnvironment,
} from '#core/auth/passwordConfirmCookie';
import { createRequirePasswordConfirmMiddleware } from '#core/http/requirePasswordConfirmMiddleware';

import { withJsonErrorHandling } from '../helpers/jsonErrors';

for (const authVersion of [0, 5]) {
	test(`a session cookie cannot replace password confirmation (authVersion=${authVersion})`, async () => {
		const environment = {
			APP_ENV: 'production',
			SESSION_SECRET: 'shared-session-and-confirmation-regression-secret',
		};

		const confirmationOptions = passwordConfirmOptionsFromEnvironment(environment);

		const sessionPair = 'strata_session=browser-session-credential';

		const request = new Request('https://example.test/account/export', {
			headers: {
				accept: 'application/json',
				cookie: `${sessionPair}; ${confirmationOptions.cookieName}=browser-session-credential`,
			},
		});

		const requireConfirmation = createRequirePasswordConfirmMiddleware(confirmationOptions);

		const authenticate = withJsonErrorHandling((request: Request) =>
			runWithAuthContext({ id: 7, isActive: true, authVersion }, null, () =>
				requireConfirmation(request, async () => new Response('protected export')),
			),
		);

		const substituted = await authenticate(request);

		expect(substituted.status).toBe(423);
		expect(await substituted.json()).toEqual({
			code: 'password_confirmation_required',
			error: 'Password confirmation required.',
		});

		const confirmationPair =
			createPasswordConfirmCookie(7, authVersion, confirmationOptions).split(';')[0] ?? '';

		const confirmed = await authenticate(
			new Request(request.url, {
				headers: { accept: 'application/json', cookie: `${sessionPair}; ${confirmationPair}` },
			}),
		);

		expect(confirmed.status).toBe(200);
		expect(await confirmed.text()).toBe('protected export');
	});
}
