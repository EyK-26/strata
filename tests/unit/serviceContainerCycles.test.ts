import { expect, test } from 'bun:test';

import {
	isServiceDeclaration,
	resourceService,
	service,
	valueService,
} from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';

import { ServiceContainer } from '../../src/core/contracts/container';
import { compileServiceGraph } from '../../src/core/runtime/serviceGraph';

test('a cancelled start publishes no service at any admission checkpoint', async () => {
	const reason = new Error('Initialization cancelled');

	for (const phase of ['before-factory', 'after-factory', 'during-reflection'] as const) {
		const token = createServiceToken<object>(phase);

		const container = new ServiceContainer();

		const cancellation = new AbortController();

		let calls = 0;

		const graph = compileServiceGraph([
			service(token, {
				lifetime: 'application',
				create: () => {
					calls++;

					if (phase === 'after-factory') {
						cancellation.abort(reason);
					}

					return new Proxy(
						{},
						{
							getOwnPropertyDescriptor(target, property) {
								cancellation.abort(reason);

								return Reflect.getOwnPropertyDescriptor(target, property);
							},
						},
					);
				},
			}),
		]);

		if (phase === 'before-factory') {
			cancellation.abort(reason);
		}

		await expect(
			graph.start(container, cancellation.signal, {
				acquire: () => {
					throw new Error('No resource is declared.');
				},
			}),
		).rejects.toBe(reason);
		expect(container.has(token)).toBe(false);
		expect(calls).toBe(phase === 'before-factory' ? 0 : 1);
	}
});

test('a factory that is running is awaited before a cancelled or expired start rejects', async () => {
	for (const lifetime of ['application', 'execution'] as const) {
		const token = createServiceToken<object>(`slow ${lifetime}`);

		const cancellation = new AbortController();

		const release = Promise.withResolvers<object>();

		const entered = Promise.withResolvers<void>();

		let expired = false;

		const graph = compileServiceGraph([
			service(token, {
				lifetime,
				create: () => {
					// Both admission checks refuse from here on.
					if (lifetime === 'application') {
						cancellation.abort(new Error('cancelled'));
					} else {
						expired = true;
					}

					entered.resolve();

					return release.promise;
				},
			}),
		]);

		const container = new ServiceContainer();

		const acquisition = {
			acquire: () => {
				throw new Error('No resource is declared.');
			},
		};

		let settled = false;

		const started = (
			lifetime === 'application'
				? graph.start(container, cancellation.signal, acquisition)
				: graph.startExecution(
						container,
						cancellation.signal,
						() => {
							if (expired) {
								throw new Error('deadline passed');
							}
						},
						acquisition,
					)
		).finally(() => {
			settled = true;
		});

		await entered.promise;
		await Bun.sleep(0);
		// The caller closes what the factory uses only after this settles.
		expect(settled).toBe(false);
		const failure = new Error('factory failed after the cancellation');

		release.reject(failure);
		await expect(started).rejects.toBe(failure);
		expect(container.has(token)).toBe(false);
	}
});

test('the service graph rejects malformed records, unknown overrides and repeated overrides', () => {
	const token = createServiceToken<string>('configured value');

	const original = valueService(token, 'original');

	const override = valueService(token, 'override');

	const invalid = 'SERVICE_GRAPH_INVALID_DECLARATION';

	expect(() => compileServiceGraph(null as never)).toThrow(invalid);
	expect(() => compileServiceGraph([null as never])).toThrow(invalid);
	expect(() => compileServiceGraph([{ ...original, kind: 'unknown' } as never])).toThrow(invalid);
	expect(() => compileServiceGraph([{ ...original, lifetime: 'execution' } as never])).toThrow(
		'SERVICE_GRAPH_INVALID_LIFETIME',
	);
	expect(() => compileServiceGraph([], [override])).toThrow('SERVICE_GRAPH_UNKNOWN_OVERRIDE');
	expect(() => compileServiceGraph([original], [override, override])).toThrow(
		'SERVICE_GRAPH_DUPLICATE_OVERRIDE',
	);
});

test('an execution graph observes cancellation before publishing services or acquiring resources', async () => {
	const reason = new Error('Assembly cancelled');

	const token = createServiceToken<object>('cancelled resource');

	const notAcquired = () => {
		throw new Error('Cancelled resource must not open');
	};

	const alreadyCancelled = new AbortController();

	alreadyCancelled.abort(reason);
	await expect(
		compileServiceGraph().startExecution(
			new ServiceContainer(),
			alreadyCancelled.signal,
			undefined,
			{
				acquire: notAcquired,
			},
		),
	).rejects.toBe(reason);

	const cancellation = new AbortController();

	const graph = compileServiceGraph([
		resourceService(token, {
			lifetime: 'execution',
			dependencies: [],
			create() {
				cancellation.abort(reason);

				return { name: 'cancelled resource', open: notAcquired, close: notAcquired };
			},
		}),
	]);

	const container = new ServiceContainer();

	await expect(
		graph.startExecution(container, alreadyCancelled.signal, undefined, { acquire: notAcquired }),
	).rejects.toBe(reason);
	await expect(
		graph.startExecution(container, cancellation.signal, undefined, { acquire: notAcquired }),
	).rejects.toBe(reason);
	expect(container.has(token)).toBe(false);
});

test('service values reject a proxy that reports a cyclic prototype', () => {
	const token = createServiceToken<object>('cyclic payload');

	const value: object = new Proxy({}, { getPrototypeOf: () => value });

	expect(() => valueService(token, value)).toThrow('Unsupported service payload prototype shape.');
});

test('service declaration detection rejects scalars and accepts the original declaration', () => {
	const token = createServiceToken<number>('scalar value');

	expect(isServiceDeclaration(1)).toBe(false);
	expect(isServiceDeclaration(null)).toBe(false);
	expect(isServiceDeclaration(valueService(token, 1))).toBe(true);
});

test('untyped string service keys reject before changing existing registrations', () => {
	const container = new ServiceContainer();

	const token = createServiceToken<number>('stable');

	container.set(token, 7);
	for (const operation of [
		() => container.set('name' as never, 1),
		() => container.resolve('name' as never),
		() => container.has('name' as never),
	]) {
		expect(operation).toThrow('Expected an opaque service token.');
		expect(container.resolve(token)).toBe(7);
	}
});

test('service graph errors name the services and tokens involved', () => {
	// Compilation never opens a resource.
	const create = () => ({
		name: 'unopened',
		open: () => ({ ok: true as const, value: {} }),
		close: () => undefined,
	});

	const reports = createServiceToken<object>('reports.service');

	const mailer = createServiceToken<object>('mail.transport');

	const request = createServiceToken<object>('request.scope');

	const cycleA = createServiceToken<object>('cycle.a');

	const cycleB = createServiceToken<object>('cycle.b');

	const cases: [() => unknown, string][] = [
		[
			() =>
				compileServiceGraph([
					resourceService(reports, { lifetime: 'application', dependencies: [mailer], create }),
				]),
			'SERVICE_GRAPH_MISSING_DEPENDENCY: reports.service needs mail.transport, which no service registers',
		],
		[
			() => compileServiceGraph([valueService(reports, {}), valueService(reports, {})]),
			'SERVICE_GRAPH_DUPLICATE_TOKEN: reports.service is registered twice. The framework or another provider already declares it',
		],
		[
			() => compileServiceGraph([], [valueService(reports, {})]),
			'SERVICE_GRAPH_UNKNOWN_OVERRIDE: reports.service is overridden, but no service registers it',
		],
		[
			() =>
				compileServiceGraph(
					[valueService(reports, {})],
					[valueService(reports, {}), valueService(reports, {})],
				),
			'SERVICE_GRAPH_DUPLICATE_OVERRIDE: reports.service is overridden twice',
		],
		[
			() =>
				compileServiceGraph([
					resourceService(cycleA, { lifetime: 'application', dependencies: [cycleB], create }),
					resourceService(cycleB, { lifetime: 'application', dependencies: [cycleA], create }),
				]),
			'SERVICE_GRAPH_CYCLE: a dependency cycle blocks cycle.a, cycle.b',
		],
		[
			() =>
				compileServiceGraph([
					resourceService(request, { lifetime: 'execution', dependencies: [], create }),
					resourceService(reports, { lifetime: 'application', dependencies: [request], create }),
				]),
			'SERVICE_GRAPH_CAPTIVE_DEPENDENCY: application service reports.service depends on execution service request.scope',
		],
	];

	for (const [compile, message] of cases) {
		expect(compile).toThrow(message);
	}
});
