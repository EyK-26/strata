import { describe, expect, test } from 'bun:test';

import { runWithAuthUser } from '@getstrata/core/auth/authContext';
import { CORE_AUTH_USER_DIRECTORY_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { resolveWebLayoutData } from '@getstrata/core/view/webLayoutData';

import type { ServiceContainer } from '../../src/core/contracts/container';

function containerWithDirectory(findByIdOrThrow: (id: number) => Promise<unknown>) {
	let lookups = 0;

	const container = {
		has: (token: unknown) => token === CORE_AUTH_USER_DIRECTORY_TOKEN,
		resolve: () => ({
			findByIdOrThrow: (id: number) => {
				lookups++;

				return findByIdOrThrow(id);
			},
		}),
	} as unknown as ServiceContainer;

	return { container, lookups: () => lookups };
}

const emptyContainer = {
	has: () => false,
	resolve: () => {
		throw new Error('unused');
	},
} as unknown as ServiceContainer;

describe('default layout user loading', () => {
	test('non-numeric or non-positive auth ids have no layout user and skip the directory', async () => {
		const { container, lookups } = containerWithDirectory(async () => ({
			email: 'x@example.test',
		}));

		for (const id of ['external-uuid', 0, -4, 1.5]) {
			const data = await runWithAuthUser(
				{ isActive: true, authVersion: 0, id, abilities: [] },
				() => resolveWebLayoutData(container),
			);

			expect(data.authUser).toBeNull();
		}

		expect(lookups()).toBe(0);
	});

	test('a user missing from the directory renders as signed out', async () => {
		const { container, lookups } = containerWithDirectory(async () => {
			throw new Error('User not found');
		});

		const data = await runWithAuthUser(
			{ isActive: true, authVersion: 0, id: 12, abilities: [] },
			() => resolveWebLayoutData(container, undefined, { userKey: 'currentUser' }),
		);

		expect(data.currentUser).toBeNull();
		expect(lookups()).toBe(1);
	});

	test('without a directory the auth context alone supplies id and role', async () => {
		const data = await runWithAuthUser(
			{ isActive: true, authVersion: 0, id: '5', abilities: [] },
			() => resolveWebLayoutData(emptyContainer),
		);

		expect(data.authUser).toEqual({ id: 5, email: '', role: 'member' });
	});
});

describe('established request metadata', () => {
	test('reuses the CSRF token already issued for the current request', async () => {
		const request = new Request('http://example.test/dashboard');

		const data = await runWithRequestMeta(
			{
				ipAddress: null,
				userAgent: null,
				request,
				csrfToken: 'issued-token',
				resolveCspNonce: () => 'n-1',
			},
			() => resolveWebLayoutData(emptyContainer, request),
		);

		expect(data.csrfToken).toBe('issued-token');
		expect(data.cspNonce).toBe('n-1');
		expect(data.flash).toBeNull();

		const withoutToken = await runWithRequestMeta(
			{ ipAddress: null, userAgent: null, request },
			() => resolveWebLayoutData(emptyContainer, request),
		);

		expect(withoutToken.csrfToken).toBe('');
		expect(withoutToken.cspNonce).toBe('');
	});
});
