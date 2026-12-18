import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
} from '@getstrata/bootstrap/config';
import type { AppDependencies } from '@getstrata/bootstrap/contracts';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { definePolicies, Policy, PolicyGate, routePolicy } from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { createAuthorizeMiddleware } from '@getstrata/core/http/authorizeMiddleware';
import { composeMiddleware } from '@getstrata/core/http/middleware';

import {
	enableDevAuthHeaders,
	guestGuardOptions,
	restoreDevAuthHeaders,
} from '../helpers/devAuthHeaders';

class ProjectPolicy extends Policy {
	archiveAll(user: { role?: string } | null): boolean {
		return user?.role === 'member';
	}
}

import { createMockDependencies } from './testHelpers';

function createKernelDependencies(): AppDependencies {
	const container = new ServiceContainer();

	container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
	const gate = new PolicyGate();

	container.set(CORE_POLICY_GATE_TOKEN, gate);
	container.set(CORE_POLICY_REGISTRY_TOKEN, gate);

	return createMockDependencies(
		container,
		new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
	);
}

describe('createAuthorizeMiddleware', () => {
	let previousHeaders: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
	});
	afterEach(() => {
		restoreDevAuthHeaders(previousHeaders);
	});
	test('returns 403 when the policy rejects the action', async () => {
		const gate = new PolicyGate();

		const auth = new AuthManager(new GuestGuard(guestGuardOptions()));

		gate.register('project', new ProjectPolicy());
		const handler = composeMiddleware(
			createAuthorizeMiddleware(gate, auth, 'project', 'archiveAll'),
		)(async () => Response.json({ ok: true }));

		const response = await handler(new Request('http://example.test/projects/1'));

		expect(response.status).toBe(403);
	});

	test('allows authorized users through', async () => {
		const gate = new PolicyGate();

		const auth = new AuthManager(new GuestGuard(guestGuardOptions()));

		gate.register('project', new ProjectPolicy());
		const handler = composeMiddleware(
			createAuthorizeMiddleware(gate, auth, 'project', 'archiveAll'),
		)(async () => Response.json({ ok: true }));

		const response = await handler(
			new Request('http://example.test/projects/1', {
				headers: {
					'x-authenticated-user-id': '1',
					'x-authenticated-user-role': 'member',
				},
			}),
		);

		expect(response.status).toBe(200);
	});
});

describe('HttpKernel policy routes', () => {
	let previousHeaders: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
	});
	afterEach(() => {
		restoreDevAuthHeaders(previousHeaders);
	});
	test('applies auth and policy middleware to route handlers', async () => {
		const dependencies = createKernelDependencies();

		const gate = dependencies.container.resolve(CORE_POLICY_REGISTRY_TOKEN);

		const policies = definePolicies({ project: new ProjectPolicy() });

		gate.register('project', policies.project);

		const kernel = createHttpKernel(dependencies);

		const handler = kernel.route(async () => Response.json({ ok: true }), {
			policy: routePolicy(policies, 'project', 'archiveAll'),
		});

		const response = await handler(
			new Request('http://example.test/projects/1', {
				method: 'DELETE',
				headers: {
					'x-authenticated-user-id': '2',
					'x-authenticated-user-role': 'member',
				},
			}),
		);

		expect(response.status).toBe(200);
	});
});
