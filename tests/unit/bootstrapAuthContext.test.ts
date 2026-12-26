import { describe, expect, test } from 'bun:test';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import type { AppDependencies } from '#bootstrap/contracts';
import { type AuthUser, currentAuthUser } from '#core/auth/authContext';
import { establishedAuthReader } from '#core/auth/authReader';
import { createAuthMiddleware } from '#core/http/authMiddleware';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { authFixtureOutcome } from '../helpers/authOutcome';

import { createMockDependencies } from './testHelpers';

function createDependencies(authUser: AuthUser | null): AppDependencies {
	const container = new ServiceContainer();

	container.set(CORE_AUTH_TOKEN, {
		...establishedAuthReader,
		authenticate: () => authFixtureOutcome(authUser),
		resolve: async () => authUser,
	});

	return createMockDependencies(container);
}

describe('bootstrap auth context', () => {
	test('wrapWebGlobalAdmin reads the same async auth store as createAuthMiddleware', async () => {
		const admin: AuthUser = {
			isActive: true,
			authVersion: 0,
			id: 1,
			role: 'admin',
			abilities: ['*'],
			emailVerifiedAt: new Date(0),
		};

		const dependencies = createDependencies(admin);

		const kernel = createHttpKernel(dependencies);

		const auth = dependencies.container.resolve(CORE_AUTH_TOKEN);

		const handler = kernel.route(
			async () => {
				expect(currentAuthUser()?.role).toBe('admin');

				return new Response('ok');
			},
			{ surface: 'web', auth: 'verified', admin: true },
		);

		const request = new Request('http://example.test/admin');

		const response = await createAuthMiddleware(auth as never)(request, async () =>
			handler(request),
		);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('ok');
	});
});
