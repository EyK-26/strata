import { describe, expect, test } from 'bun:test';

import type { ModuleServices } from '#bootstrap/contracts';
import { defineJob } from '#bootstrap/jobs';
import { registerJobs } from '#bootstrap/queue/defaultJobs';
import { handlerResolve } from '#core/contracts/executionOwnership';
import { valueService } from '#core/contracts/services';
/**
 * Jobs receive the application's services: job factories and discovered job classes are
 * constructed with them, and `JobContext.services` is the same read-only view.
 */
import {
	createDeferredServices,
	createServiceToken,
	type ServiceResolver,
} from '#core/contracts/token';
import { Job, type JobContext } from '#core/queue/index';
import { JobRegistry } from '#core/queue/jobRegistry';
import { runQueueAttempt } from '#core/queue/jobRunner';
import { createApplication } from '#core/runtime/application';

import { ServiceContainer } from '../../src/core/contracts/container';
import { bindExecutionServices } from '../../src/core/contracts/handlerScope';

const GREETING = createServiceToken<string>('fixture.greeting');

function container(): ServiceContainer {
	const services = new ServiceContainer();

	services.set(GREETING, 'hello');

	return services;
}

describe('deferred services', () => {
	test('refuse resolution until attached, then read the attached container', () => {
		const deferred = createDeferredServices('Fixture services are not attached.');

		expect(deferred.services.has(GREETING)).toBe(false);
		expect(() => deferred.services.resolve(GREETING)).toThrow('Fixture services are not attached.');

		const attached = container();

		deferred.attach(attached);
		expect(deferred.services.has(GREETING)).toBe(true);
		expect(deferred.services.resolve(GREETING)).toBe('hello');

		// Bindings made after attaching are visible: the view reads the container, not a copy.
		const LATE = createServiceToken<number>('fixture.late');

		attached.set(LATE, 7);
		expect(deferred.services.resolve(LATE)).toBe(7);
	});

	test('attach to one container only and expose no way to bind', () => {
		const deferred = createDeferredServices('unused');

		deferred.attach(container());
		expect(() => deferred.attach(container())).toThrow(
			'These services are already attached to an application container.',
		);
		expect(Object.isFrozen(deferred.services)).toBe(true);
		expect(Object.keys(deferred.services).sort()).toEqual(['has', 'resolve']);
	});
});

test('a handler resolves from its fallback, and from nothing without one', () => {
	expect(handlerResolve(undefined, container())(GREETING)).toBe('hello');
	expect(() => handlerResolve(undefined)(GREETING)).toThrow('active application execution');
});

test('the execution resolver expires with the invocation and cannot be rebound', async () => {
	const owner = createApplication({ providers: [], services: [valueService(GREETING, 'owned')] });

	await owner.start();
	try {
		const execution = await owner.run(({ context }) => {
			expect(handlerResolve(context, container())(GREETING)).toBe('owned');
			expect(() => bindExecutionServices(context, container().resolve)).toThrow('already owns');

			return context;
		});

		await owner.run(() => {
			expect(() => handlerResolve(execution, container())(GREETING)).toThrow(
				'APPLICATION_SCOPE_EXPIRED',
			);
		});
	} finally {
		await owner.stop();
	}
});

test('defined job validation and a missing service fails the attempt', async () => {
	const handle = (_payload: object, _context: unknown, services: ModuleServices) => {
		services.resolve(GREETING);
		throw new Error('Unexpected handler.');
	};

	expect(() => defineJob({ name: ' ', handle })).toThrow('nonempty name');

	for (const [limit, minimum, maximum] of [
		['maxAttempts', 1, Number.MAX_SAFE_INTEGER],
		['backoffMs', 0, 2_147_483_647],
		['timeoutMs', 1, 2_147_483_647],
	] as const) {
		for (const value of [minimum - 1, maximum + 1, minimum + 0.5, Number.NaN]) {
			expect(() => defineJob({ name: 'notify', handle, [limit]: value })).toThrow(
				`Job ${limit} must be an integer between ${minimum} and ${maximum}.`,
			);
		}

		for (const value of [minimum, maximum]) {
			const Limited = defineJob({ name: 'notify', handle, [limit]: value });

			expect(new Limited()[limit]).toBe(value);
		}
	}

	const Notify = defineJob({ name: 'notify', handle });

	const registry = new JobRegistry();

	registry.attachServices(new ServiceContainer());
	registry.register(Notify.jobName, () => new Notify());
	await expect(new Notify().handle({})).rejects.toThrow('queue attempt context');

	expect(
		await runQueueAttempt(
			{ name: Notify.jobName, jobId: 'missing', attempts: 0, payload: {} },
			{ runAttempt: (_envelope, context, work) => work(context) },
			registry,
			{ retryPolicy: { maxAttempts: 1, backoffMs: 0 } },
		),
	).toMatchObject({
		kind: 'failed',
		failure: {
			stage: 'handler',
			error: { message: 'Service "fixture.greeting" is not registered.' },
		},
	});
});

describe('job registry services', () => {
	test('factories receive the registry services; unattached, resolving one fails clearly', () => {
		const registry = new JobRegistry();

		const received: ServiceResolver[] = [];

		class Greeter extends Job {
			async handle() {}
		}

		registry.register('greeter', (services) => {
			received.push(services);

			return new Greeter();
		});

		registry.create('greeter');
		expect(received).toEqual([registry.services]);
		expect(() => registry.services.resolve(GREETING)).toThrow(
			'Job services are unavailable: this job registry is not attached to an application container.',
		);

		registry.attachServices(container());
		expect(registry.services.resolve(GREETING)).toBe('hello');
		expect(() => registry.attachServices(container())).toThrow('already attached');
	});

	test('discovered classes and manifest factories are constructed with the services', async () => {
		const registry = new JobRegistry();

		registry.attachServices(container());

		class ClassJob extends Job {
			static override readonly jobName = 'services.class';
			readonly greeting: string;

			constructor(services: ServiceResolver) {
				super();
				this.greeting = services.resolve(GREETING);
			}

			async handle() {}
		}

		class FactoryJob extends Job {
			constructor(readonly greeting: string) {
				super();
			}

			async handle() {}
		}

		registerJobs(registry, [
			ClassJob,
			{
				name: 'services.factory',
				create: (services) => new FactoryJob(services.resolve(GREETING)),
			},
		]);

		const constructed = registry.create('services.class');

		expect(constructed).toBeInstanceOf(ClassJob);
		expect((constructed as ClassJob).greeting).toBe('hello');
		expect((registry.create('services.factory') as FactoryJob).greeting).toBe('hello');
	});

	test('handle receives the registry services in its context', async () => {
		const registry = new JobRegistry();

		registry.attachServices(container());

		const seen: JobContext[] = [];

		class Recorded extends Job {
			async handle(_payload: object, context?: JobContext) {
				if (context) {
					seen.push(context);
				}
			}
		}

		registry.register('recorded', () => new Recorded());

		expect(
			await runQueueAttempt(
				{ name: 'recorded', jobId: 'recorded-1', attempts: 0, payload: {} },
				{ runAttempt: (_envelope, context, work) => work(context) },
				registry,
				{ retryPolicy: { maxAttempts: 1, backoffMs: 0 } },
			),
		).toEqual({ kind: 'completed' });

		expect(seen).toHaveLength(1);
		expect(seen[0]?.services).toBe(registry.services);
		expect(seen[0]?.services.resolve(GREETING)).toBe('hello');
	});
});
