import { afterEach, describe, expect, test } from 'bun:test';

import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_QUEUE_TOKEN,
} from '@getstrata/bootstrap/config';
import type { AppDependencies } from '@getstrata/bootstrap/contracts';
import { createWebRoutes } from '@getstrata/bootstrap/createWebRoutes';
import { routeHandler } from '@getstrata/bootstrap/testing';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { PolicyGate } from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';
import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { createWebErrorView, type WebErrorViewInput } from '@getstrata/core/view';
import { CORE_WEB_ERROR_VIEW_TOKEN } from '@getstrata/core/view/tokens';

import { ServiceContainer } from '../../src/core/contracts/container';
import { guestGuardOptions } from '../helpers/devAuthHeaders';
import { inlineQueue } from '../helpers/inlineQueue';
import { restoreEnvVar } from '../helpers/restoreEnv';

import { createMockDependencies } from './testHelpers';

const previousFrontendMode = process.env.FRONTEND_MODE;

function createTestDependencies(errorView?: (input: WebErrorViewInput) => string): AppDependencies {
	const dependencies = createMockDependencies(
		new ServiceContainer(),
		new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
	);

	dependencies.container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
	dependencies.container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate());
	dependencies.container.set(CORE_QUEUE_TOKEN, inlineQueue());
	dependencies.container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => undefined,
		tokenCan: () => true,
	});

	if (errorView) {
		dependencies.container.set(
			CORE_WEB_ERROR_VIEW_TOKEN,
			createWebErrorView({ render: (input) => errorView(input) }),
		);
	}

	return dependencies;
}

const customNotFound = (input: WebErrorViewInput) =>
	`<!doctype html><h1>custom ${input.status}: ${input.title}</h1>`;

afterEach(() => {
	restoreEnvVar('FRONTEND_MODE', previousFrontendMode);
});

describe('createWebRoutes missing assets', () => {
	test("render through the application's registered error view", async () => {
		const routes = createWebRoutes(createTestDependencies(customNotFound), { modules: [] });

		const response = await routeHandler(
			routes,
			'/assets/*',
		)(new Request('http://localhost/assets/missing-fixture.css'));

		expect(response.status).toBe(404);
		expect(await response.text()).toBe('<!doctype html><h1>custom 404: Not Found</h1>');
	});
});
