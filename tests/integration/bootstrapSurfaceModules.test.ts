import { describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { CORE_AUTH_TOKEN } from '#bootstrap/config';
import type { AppDependencies } from '#bootstrap/contracts';
import { resolveMembershipService } from '#bootstrap/membershipService';
import { createDefaultMiddleware } from '#bootstrap/middleware';
import { prefixRouteMap } from '#bootstrap/prefixRouteMap';
import { absentAuth, invalidAuth } from '#core/auth/authOutcome';
import { resolveMembershipService as coreResolveMembershipService } from '#core/auth/membershipService';
import { InvalidCredentialsError } from '#core/errors/http';
import { requestIdMiddleware } from '#core/http/middleware';

import { ServiceContainer } from '../../src/core/contracts/container';
import { createMockDependencies } from '../unit/testHelpers';

describe('bootstrap re-export modules', () => {
	test('the membership service resolver is the core one', () => {
		expect(resolveMembershipService).toBe(coreResolveMembershipService);
	});
});

describe('prefixRouteMap', () => {
	test('joins a prefix and paths with exactly one slash, keeping handlers', () => {
		const list = () => new Response('list');

		const show = () => new Response('show');

		expect(prefixRouteMap('/api/', { '/posts': list, 'posts/:id': show })).toEqual({
			'/api/posts': list,
			'/api/posts/:id': show,
		});
		expect(prefixRouteMap('', { health: 1 })).toEqual({ '/health': 1 });
		expect(prefixRouteMap('/v1', {})).toEqual({});
	});
});

describe('createDefaultMiddleware', () => {
	function dependenciesWithAuth(auth: { authenticate: () => unknown }): AppDependencies {
		const container = new ServiceContainer();

		container.set(CORE_AUTH_TOKEN, auth as never);

		return createMockDependencies(container);
	}

	test('runs request-id first, then authenticates through the container auth service', async () => {
		const [requestId, auth] = createDefaultMiddleware(
			dependenciesWithAuth({ authenticate: () => absentAuth }),
		);

		expect(requestId).toBe(requestIdMiddleware);
		assert.ok(auth);
		const response = await auth(new Request('http://example.test/'), async () => {
			return new Response('through');
		});

		expect(await response.text()).toBe('through');
	});

	test('rejects requests whose credentials the auth service reports as invalid', async () => {
		const [, auth] = createDefaultMiddleware(
			dependenciesWithAuth({ authenticate: () => invalidAuth('guest') }),
		);

		assert.ok(auth);
		await expect(
			auth(new Request('http://example.test/'), async () => new Response('unreachable')),
		).rejects.toBeInstanceOf(InvalidCredentialsError);
	});
});
