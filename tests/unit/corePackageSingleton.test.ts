import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import type { ServiceToken } from '@getstrata/core/contracts/token';

const CORE_DIST = join(process.cwd(), 'packages/strata-core/dist');

describe('@getstrata/core published bundle singletons', () => {
	test('main and authContext subpath share currentAuthUser', async () => {
		const main = await import(join(CORE_DIST, 'index.js'));

		const subpath = await import(join(CORE_DIST, 'entries/auth/authContext.js'));

		expect(main.currentAuthUser).toBe(subpath.currentAuthUser);
	});

	test('main and tenantContext subpath share currentTenantId', async () => {
		const main = await import(join(CORE_DIST, 'index.js'));

		const subpath = await import(join(CORE_DIST, 'entries/tenant/tenantContext.js'));

		expect(main.currentTenantId).toBe(subpath.currentTenantId);
	});

	test('main and http subpath share securedBindRouteModel', async () => {
		const main = await import(join(CORE_DIST, 'index.js'));

		const subpath = await import(join(CORE_DIST, 'entries/http.js'));

		expect(main.securedBindRouteModel).toBe(subpath.securedBindRouteModel);
	});

	test('main and membershipContext subpath share hasOrgMembership', async () => {
		const main = await import(join(CORE_DIST, 'index.js'));

		const subpath = await import(join(CORE_DIST, 'entries/auth/membershipContext.js'));

		expect(main.hasOrgMembership).toBe(subpath.hasOrgMembership);
	});

	test('queue registries have explicit owners across package subpaths', async () => {
		const main = await import(join(CORE_DIST, 'index.js'));

		const subpath = await import(join(CORE_DIST, 'entries/queue/jobRegistry.js'));

		expect('jobRegistry' in main).toBe(false);
		expect('jobRegistry' in subpath).toBe(false);
		const first = new main.JobRegistry();

		const second = new subpath.JobRegistry();

		first.register('owned', () => ({ handle: async () => {} }));
		expect(first.has('owned')).toBe(true);
		expect(second.has('owned')).toBe(false);
	});

	test('@getstrata/core workspace imports resolve through one tenantContext module', async () => {
		const main = await import('@getstrata/core');

		const subpath = await import('@getstrata/core/tenant/tenantContext');

		expect(main.currentTenantId).toBe(subpath.currentTenantId);
	});

	test('main and outbox subpath retain durable identity without ambient owners', async () => {
		const main = await import(join(CORE_DIST, 'index.js'));

		const outbox = await import(join(CORE_DIST, 'entries/events/outbox.js'));

		expect(typeof outbox.SqlOutbox).toBe('function');
		expect(outbox.SqlOutbox).toBe(main.SqlOutbox);
		expect(outbox.createOutboxMigration).toBe(main.createOutboxMigration);
		for (const name of [
			'hasActiveTransaction',
			'runInTransaction',
			'afterCommit',
			'requestTransactionRollback',
			'eventBus',
			'readSharedEventBus',
			'dispatchModelEvent',
			'runWithDeferredModelEvents',
		]) {
			expect(name in main).toBe(false);
		}

		const events = await import(join(CORE_DIST, 'entries/events.js'));

		expect(events.EventBus).toBe(main.EventBus);
		expect(events.modelEventName).toBe(main.modelEventName);
		const bus = new events.EventBus();

		let calls = 0;

		const name = events.modelEventName('installed', 'created');

		bus.listen(name, () => {
			calls++;
		});
		await bus.dispatch(name, {});
		expect(calls).toBe(1);
		for (const name of [
			'eventBus',
			'readSharedEventBus',
			'dispatchModelEvent',
			'runWithDeferredModelEvents',
		]) {
			expect(name in events).toBe(false);
		}

		expect(await Bun.file(join(CORE_DIST, 'entries/database/transaction.js')).exists()).toBe(false);
	});

	test('main and view subpath share createWebErrorView', async () => {
		const main = await import(join(CORE_DIST, 'index.js'));

		const subpath = await import(join(CORE_DIST, 'entries/view.js'));

		expect(main.createWebErrorView).toBe(subpath.createWebErrorView);
	});

	test('shared shims keep subpath-only helpers reachable at runtime', async () => {
		const main = await import(join(CORE_DIST, 'index.js'));

		const safeUrl = await import(join(CORE_DIST, 'entries/security/safeUrl.js'));

		const webError = await import(join(CORE_DIST, 'entries/http/webErrorResponse.js'));

		const loginThrottle = await import(join(CORE_DIST, 'entries/http/loginThrottleMiddleware.js'));

		const view = await import(join(CORE_DIST, 'entries/view.js'));

		expect(typeof safeUrl.assertSafeOutboundUrl).toBe('function');
		expect(typeof safeUrl.assertSafeOutboundUrlResolved).toBe('function');
		expect(typeof safeUrl.isBlockedHostname).toBe('function');
		expect(typeof safeUrl.isBlockedIpAddress).toBe('function');
		expect(safeUrl.assertSafeOutboundUrl).toBe(main.assertSafeOutboundUrl);

		expect(typeof webError.webErrorResponse).toBe('function');
		expect(typeof webError.logServerError).toBe('function');
		expect(typeof webError.normalizeFieldErrors).toBe('function');
		expect(webError.webErrorResponse).toBe(main.webErrorResponse);

		expect(typeof loginThrottle.resolveLoginIdentity).toBe('function');
		expect(typeof loginThrottle.resolveLoginEmail).toBe('function');
		expect(typeof loginThrottle.createMemoryLoginThrottleMiddleware).toBe('function');
		expect(loginThrottle.resolveLoginIdentity).toBe(main.resolveLoginIdentity);

		expect(typeof view.renderWebErrorHtml).toBe('function');
		expect(view.renderWebErrorHtml).toBe(main.renderWebErrorHtml);
	});
});

test('workspace queue registry token belongs to the source token owner', async () => {
	const registry = await import('@getstrata/core/queue/jobRegistry');

	const tokens = await import('@getstrata/core/contracts/token');

	const services = await import('@getstrata/core/contracts/services');

	expect(tokens.isServiceToken(registry.QUEUE_JOB_REGISTRY_TOKEN)).toBe(true);
	expect(() => services.valueService(registry.QUEUE_JOB_REGISTRY_TOKEN, new registry.JobRegistry())).not.toThrow();
});

test('published queue registry token uses canonical opaque token ownership', async () => {
	const registry = await import(join(CORE_DIST, 'entries/queue/jobRegistry.js'));

	const tokens = await import(join(CORE_DIST, 'entries/contracts/token.js'));

	const services = await import(join(CORE_DIST, 'entries/contracts/services.js'));

	const value = new registry.JobRegistry();

	expect(tokens.isServiceToken(registry.QUEUE_JOB_REGISTRY_TOKEN)).toBe(true);
	expect(() =>
		services.valueService(registry.QUEUE_JOB_REGISTRY_TOKEN, value),
	).not.toThrow();
	const forged = { name: 'core.queueJobRegistry' };

	expect(tokens.isServiceToken(forged)).toBe(false);
	expect(() => services.valueService(forged as unknown as ServiceToken<unknown>, value)).toThrow(
		'Expected an opaque service token',
	);
});

test('compiled leaf surfaces omit unrelated root names and private ORM construction', async () => {
	for (const [subpath, omitted] of [
		['auth/authContext', ['Model', 'signJwt', 'SqlOutbox']],
		['database/baseRepository', ['signJwt', 'getRepositoryBinding']],
		['database/model', ['signJwt', 'SqlOutbox', 'createBoundModel', 'getModelBinding']],
		['database/repositoryQuery', ['signJwt', 'snapshotRepositoryQuery']],
		['view', ['Model', 'signJwt', 'SqlOutbox']],
	] as const) {
		const module = await import(join(CORE_DIST, 'entries', subpath + '.js'));

		for (const name of omitted) {
			expect(name in module).toBe(false);
		}
	}
});
