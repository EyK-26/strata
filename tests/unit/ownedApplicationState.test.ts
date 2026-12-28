import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Server } from 'bun';

import { type NodeSamlModule, SamlServiceProvider } from '#core/auth/saml/samlServiceProvider';
import { CORE_HTTP_METRICS_TOKEN } from '#core/contracts/serviceTokens';
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import { createMetricsMiddleware } from '#core/http/metricsMiddleware';
import type { PrometheusRegistry } from '#core/metrics/prometheus';
import { createApplication } from '#core/runtime/application';
import { runDueScheduledTasks, Schedule } from '#core/scheduler/schedule';
import { resolveSafeOutboundTarget } from '#core/security/safeUrl';

import { createMetricsRoutes } from '../../src/bootstrap/metricsRoutes';
import { webServerResource } from '../../src/bootstrap/web/server';
import { applicationServices } from '../helpers/applicationServices';
import { InMemorySamlAssertionReplayStore } from '../helpers/inMemorySamlReplayStore';
import { createMemorySamlRequestCache } from '../helpers/inMemorySamlRequestCache';
import { serverOptions } from '../helpers/openServer';
import { requestCounts } from '../helpers/requestMetrics';
import { stubRuns } from '../helpers/scheduledRuns';

test('native HTTP applications own independent counters even with shared service declarations', async () => {
	const services = applicationServices(
		{ CACHE_DRIVER: 'array', QUEUE_DRIVER: 'sync' },
		async () => {
			throw new Error('No persistence expected');
		},
		'/tmp',
	);

	const servers: Server<unknown>[] = [];

	const registries: PrometheusRegistry[] = [];

	const applications = [0, 1].map((index) =>
		createApplication({
			services,
			providers: [],
			transports: [
				{
					name: 'http',
					async setup(scope) {
						const registry = scope.resolve(CORE_HTTP_METRICS_TOKEN);

						registries[index] = registry;
						const observe = createMetricsMiddleware(registry);

						const { routes: metrics } = createMetricsRoutes({
							registry,
							authorization: { production: false },
						});

						servers[index] = await scope.acquire(
							webServerResource(
								serverOptions({
									env: { APP_ENV: 'test' },
									routes: {
										'/work/:id': (request: Request) =>
											observe(request, async () => new Response('ok')),
										...metrics,
									},
								}),
							),
						);
					},
				},
			],
		}),
	);

	try {
		await Promise.all(applications.map((application) => application.start()));
		const [first, second] = servers;

		assert.ok(first && second);
		await Promise.all([
			fetch(new URL('/work/one?private=ignored', first.url)).then((response) => response.text()),
			fetch(new URL('/work/two', first.url)).then((response) => response.text()),
			fetch(new URL('/work/three', second.url)).then((response) => response.text()),
		]);
		expect(registries[0]).not.toBe(registries[1]);
		expect(registries.map((registry) => requestCounts(registry).total)).toEqual([2, 1]);
		for (const [server, count] of [
			[first, 2],
			[second, 1],
		] as const) {
			const metrics = await (await fetch(new URL('/metrics', server.url))).text();

			expect(metrics).toContain(`path="/work/:id",status="200"} ${count}`);
			expect(metrics).not.toContain('private');
			expect(metrics).not.toContain('/work/one');
		}

		const firstApplication = applications[0];

		assert.ok(firstApplication);
		expect((await firstApplication.stop()).successful).toBe(true);
		await (await fetch(new URL('/work/after-other-owner-stops', second.url))).text();
		expect(requestCounts(registries[1] as PrometheusRegistry).total).toBe(2);
	} finally {
		for (const application of applications) {
			expect((await application.stop()).successful).toBe(true);
		}
	}
});

test('parallel DNS owners cannot select each other resolver or bypass production address checks', async () => {
	const first = resolveSafeOutboundTarget('https://owner.invalid/hook', {
		production: true,
		lookup: async () => {
			await Promise.resolve();

			return [{ address: '93.184.216.34', family: 4 }];
		},
	});

	const second = resolveSafeOutboundTarget('https://owner.invalid/hook', {
		production: true,
		allowPrivate: true,
		lookup: async () => [{ address: '127.0.0.1', family: 4 }],
	});

	await expect(second).rejects.toThrow('blocked host');
	expect((await first).addresses).toEqual(['93.184.216.34']);
	expect((await resolveSafeOutboundTarget('https://8.8.8.8/hook')).addresses).toEqual(['8.8.8.8']);
});

test('SAML providers capture distinct optional module loaders without process state', async () => {
	let loads = 0;

	const loader =
		(label: string): (() => Promise<NodeSamlModule>) =>
		async () => {
			loads++;
			await Promise.resolve();

			return {
				SAML: class {
					async getAuthorizeUrlAsync() {
						return label;
					}
					async validatePostResponseAsync() {
						return { profile: null, loggedOut: true };
					}
				},
			};
		};

	const options = {
		idpSsoUrl: 'https://idp.invalid/sso',
		idpCert: 'synthetic-certificate',
		spEntityId: 'https://app.invalid/metadata',
		acsUrl: 'https://app.invalid/acs',
		idpIssuer: 'https://idp.invalid/metadata',
		replayStore: new InMemorySamlAssertionReplayStore(),
		requestCache: createMemorySamlRequestCache(),
		loadNodeSaml: loader('first'),
	};

	const first = new SamlServiceProvider(options);

	options.loadNodeSaml = loader('second');
	const second = new SamlServiceProvider(options);

	expect(
		await Promise.all([first.authorizationUrl('state'), second.authorizationUrl('state')]),
	).toEqual(['first', 'second']);
	expect(loads).toBe(2);
	expect(await first.authorizationUrl('again')).toBe('first');
	expect(loads).toBe(2);
	expect(() =>
		Reflect.construct(SamlServiceProvider, [{ ...options, loadNodeSaml: true }]),
	).toThrow('module loader');
});

test('injected throttle clocks remain local and cannot clear another owner lockout', async () => {
	let now = 0;

	const first = createMemoryThrottleStore({ now: () => now });

	const second = createMemoryThrottleStore({ now: () => 0 });

	const policy = { scope: 'login', maxAttempts: 1, decaySeconds: 60 };

	try {
		for (const store of [first, second]) {
			expect(await store.attempt('same-user', policy)).toBe('allowed');
			expect(await store.attempt('same-user', policy)).toBe('limited');
		}

		now = 60_000;
		expect(await first.attempt('same-user', policy)).toBe('allowed');
		expect(await second.attempt('same-user', policy)).toBe('limited');
		expect(() => Reflect.apply(createMemoryThrottleStore, undefined, [{ now: true }])).toThrow(
			'clock',
		);
	} finally {
		first.dispose();
		second.dispose();
	}
});

test('schedules are explicit: each owner runs its own tasks', async () => {
	const first = new Schedule();

	const second = new Schedule();

	let firstCalls = 0;

	let secondCalls = 0;

	first.command('* * * * *', 'same-name', async () => {
		firstCalls++;
	});
	second.command('* * * * *', 'same-name', async () => {
		secondCalls++;
	});
	const now = new Date('2026-01-01T12:00:00Z');

	await Promise.all([
		runDueScheduledTasks(first, now, { runs: stubRuns() }),
		runDueScheduledTasks(second, now, { runs: stubRuns() }),
	]);
	expect(firstCalls).toBe(1);
	expect(secondCalls).toBe(1);
});
