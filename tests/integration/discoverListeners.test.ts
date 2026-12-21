import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { APPLICATION_EVENT_BUS_TOKEN } from '@getstrata/bootstrap/events';
import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { EventBus, type EventListener } from '@getstrata/core/events';
import { createApplication } from '@getstrata/core/runtime/application';

import { bounded, pending } from '../fixtures/applicationOwnershipSupport';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

const repoRoot = join(import.meta.dir, '../..');

const tempDirectories: string[] = [];

async function tempDir(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-discover-listeners-'));

	tempDirectories.push(directory);

	return directory;
}

describe('discoverListeners', () => {
	afterEach(async () => {
		process.chdir(repoRoot);
		while (tempDirectories.length > 0) {
			const directory = tempDirectories.pop();

			if (directory) {
				await rm(directory, { recursive: true, force: true });
			}
		}
	});

	test('returns no declarations when src/listeners is absent', async () => {
		const { discoverListeners } = await import('../../src/bootstrap/discoverListeners');

		process.chdir(await tempDir());

		const listeners = await discoverListeners();

		expect(listeners).toEqual([]);
	});

	test('loads listeners from cwd on the first discoverListeners call', async () => {
		const root = await tempDir();

		const listenersDirectory = join(root, 'src', 'listeners');

		await mkdir(listenersDirectory, { recursive: true });
		await writeFile(
			join(listenersDirectory, 'sample.ts'),
			`export default Object.freeze({services:Object.freeze([]),repositoryEffects:Object.freeze([])});`,
		);

		process.chdir(repoRoot);
		await import('../../src/bootstrap/discoverListeners.ts');

		process.chdir(root);
		const { discoverListeners } = await import('../../src/bootstrap/discoverListeners');

		const listeners = await discoverListeners();

		expect(listeners).toHaveLength(1);
		expect(listeners[0]?.services).toEqual([]);
		expect(listeners[0]?.repositoryEffects).toEqual([]);
		expect(Object.isFrozen(listeners[0])).toBe(true);
	});
});

test('event helper subscribes only during application lifetime and releases on stop', async () => {
	const { defineEventListener } = await import('../../src/bootstrap/discoverListeners');

	const bus = new EventBus();

	const seen: unknown[] = [];

	const declarations = defineEventListener('order.paid', (payload) => {
		seen.push(payload);
	});

	const app = createApplication({
		providers: [],
		services: [valueService(APPLICATION_EVENT_BUS_TOKEN, bus), ...declarations.services],
	});

	await bus.dispatch('order.paid', 1);
	expect(seen).toEqual([]);
	await app.start();
	await bus.dispatch('order.paid', 2);
	expect(seen).toEqual([2]);
	await app.stop();
	await bus.dispatch('order.paid', 3);
	expect(seen).toEqual([2]);
});

async function startEventListener(form: 'shorthand' | 'named', handle: EventListener) {
	const { defineEventListener } = await import('../../src/bootstrap/discoverListeners');

	const bus = new EventBus();

	const listener = defineEventListener(
		'order.paid',
		form === 'shorthand'
			? handle
			: {
					dependencies: {},
					handle: (payload, { signal }) => handle(payload, signal),
				},
	);

	const owner = createApplication({
		providers: [],
		services: [valueService(APPLICATION_EVENT_BUS_TOKEN, bus), ...listener.services],
	});

	await owner.start();

	return { bus, owner };
}

for (const form of ['shorthand', 'named'] as const) {
	test(`event ${form} owns all admitted deliveries until they settle at shutdown`, async () => {
		const makeDelivery = (status: string) => ({
			status,
			entered: Promise.withResolvers<AbortSignal | undefined>(),
			release: Promise.withResolvers<void>(),
		});

		const sent = makeDelivery('sent');

		const failed = makeDelivery('failed');

		const deliveries = [sent, failed];

		const failure = new Error('Rejected during drain');

		const { bus, owner } = await startEventListener(form, async (payload, signal) => {
			const delivery = deliveries.find(({ status }) => status === payload);

			if (!delivery) {
				throw new Error('Unexpected delivery');
			}

			delivery.entered.resolve(signal);
			await delivery.release.promise;

			if (payload === 'failed') {
				throw failure;
			}
		});

		const publisher = new AbortController();

		const successful = bus.dispatch('order.paid', sent.status);

		const rejected = expect(
			bus.dispatch('order.paid', failed.status, publisher.signal),
		).rejects.toMatchObject({
			errors: [failure],
		});

		try {
			const signals = await bounded(Promise.all(deliveries.map(({ entered }) => entered.promise)));

			const stopping = owner.stop();

			expect(owner.stop()).toBe(stopping);
			await pending(stopping);
			expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
			expect(publisher.signal.aborted).toBe(false);

			sent.release.resolve();
			await successful;
			await pending(stopping);
			await expect(bus.dispatch('order.paid', 'unsubscribed')).resolves.toBeUndefined();

			failed.release.resolve();
			await rejected;
			expect((await bounded(stopping)).successful).toBe(true);
			expect(owner.stop()).toBe(stopping);
			await expect(bus.dispatch('order.paid', 'unsubscribed')).resolves.toBeUndefined();
		} finally {
			for (const { release } of deliveries) {
				release.resolve();
			}

			await Promise.all([successful, rejected, owner.stop()]);
		}
	});

	test(`event ${form} observes publisher cancellation before and during delivery`, async () => {
		const entered = Promise.withResolvers<AbortSignal | undefined>();

		const release = Promise.withResolvers<void>();

		const handled: unknown[] = [];

		const { bus, owner } = await startEventListener(form, async (payload, signal) => {
			handled.push(payload);
			entered.resolve(signal);
			await release.promise;
			signal?.throwIfAborted();
		});

		const reason = new Error('Publisher cancelled');

		const publisher = new AbortController();

		try {
			await expect(
				bus.dispatch('order.paid', 'aborted', AbortSignal.abort(reason)),
			).rejects.toMatchObject({
				errors: [reason],
			});
			expect(handled).toEqual([]);

			const delivery = bus.dispatch('order.paid', 'running', publisher.signal);

			const rejected = expect(delivery).rejects.toMatchObject({ errors: [reason] });

			const signal = await bounded(entered.promise);

			expect(signal?.aborted).toBe(false);
			publisher.abort(reason);
			expect(signal?.reason).toBe(reason);
			await pending(delivery);
			release.resolve();
			await rejected;
			expect(owner.state.phase).toBe('ready');
			expect(handled).toEqual(['running']);
		} finally {
			release.resolve();
			await owner.stop();
		}
	});
}

test('named event listeners use the registered dependency snapshot', async () => {
	const { defineEventListener } = await import('../../src/bootstrap/discoverListeners');

	const bus = new EventBus();

	const label = createServiceToken<string>('fixture.event.label');

	const fixture = { label };

	const seen: Array<{ label: string; payload: unknown }> = [];

	const listener = defineEventListener('order.paid', {
		dependencies: fixture,
		handle(payload, _context, { label }) {
			seen.push({ label, payload });
		},
	});

	fixture.label = createServiceToken('mutated');
	const owner = createApplication({
		providers: [],
		services: [
			valueService(APPLICATION_EVENT_BUS_TOKEN, bus),
			valueService(label, 'owned'),
			...listener.services,
		],
	});

	await owner.start();
	try {
		await bus.dispatch('order.paid', 1);
		expect(seen).toEqual([{ label: 'owned', payload: 1 }]);
	} finally {
		await owner.stop();
	}
});

test('model listeners attach to class and explicit repository writes after commit', async () => {
	const { defineModelListener } = await import('../../src/bootstrap/discoverListeners');

	const { defineModel, field } = await import('@getstrata/core/database/model');

	const { defineRepository } = await import('@getstrata/core/database/definitions');

	const { defineTable } = await import('@getstrata/core/database/table');

	const { BaseRepository } = await import('@getstrata/core/database/baseRepository');

	const { withBoundDatabase } = await import('../helpers/boundRepositoryHarness');

	const { service } = await import('@getstrata/core/contracts/services');

	const { createServiceToken } = await import('@getstrata/core/contracts/token');

	const { CORE_EXECUTION_CONTEXT_TOKEN } =
		await import('@getstrata/core/contracts/executionContext');

	const executionId = createServiceToken<string>('fixture.model-listener.execution');

	class Contact extends defineModel({
		table: 'contacts',
		fields: { id: field.number(), name: field.string() },
	}) {
		static $fillable = ['name'] as const;
		static $timestamps = false;
	}

	const legacy = defineRepository({
		name: 'LegacyContact',
		table: defineTable<{ id: number; name: string }, 'id'>({
			name: 'contacts',
			primaryKey: 'id',
			columns: ['id', 'name'],
		}),
		dependencies: [] as const,
		create: (binding) => new BaseRepository(binding),
	});

	const classRows: string[] = [];

	const repositoryRows: string[] = [];

	const deletedKeys: { id: number }[] = [];

	const observerSignals: AbortSignal[] = [];

	const listeners = [
		defineModelListener(Contact, 'created', (row) => {
			classRows.push(row.name);
		}),
		defineModelListener(legacy, 'created', {
			dependencies: { executionId },
			handle(row, context, services) {
				expect(services.executionId).toBe(context.execution.executionId);
				observerSignals.push(context.execution.signal);
				repositoryRows.push(row.name);
			},
		}),
		// Force-deleted listeners receive only the deleted key, typed as such.
		defineModelListener(Contact, 'force-deleted', (row) => {
			// @ts-expect-error the deleted record is gone; only its key is published
			void row.name;
			deletedKeys.push({ ...row });
		}),
		defineModelListener(legacy, 'force-deleted', (row) => {
			// @ts-expect-error the deleted record is gone; only its key is published
			void row.name;
			deletedKeys.push({ ...row });
		}),
	];

	await withIsolatedPostgres(async (isolated) => {
		await withBoundDatabase(
			{
				definition: {
					default: 'main',
					connections: { main: isolatedConnection(isolated) },
					models: [Contact],
					repositories: [legacy],
					repositoryEffects: listeners.flatMap((listener) => listener.repositoryEffects),
				},
				services: [
					service(executionId, {
						lifetime: 'execution',
						dependencies: [CORE_EXECUTION_CONTEXT_TOKEN],
						create: (context) => context.executionId,
					}),
					...listeners.flatMap((listener) => listener.services),
				],
			},
			async (database, invoke) => {
				await database.execute({
					text: 'CREATE TABLE contacts (id SERIAL PRIMARY KEY, name TEXT NOT NULL)',
					params: [],
				});
				await database.model(Contact).create({ name: 'class' });
				await database.repository(legacy).create({ name: 'repository' });
				expect(classRows).toEqual(['class']);
				expect(repositoryRows).toEqual(['repository']);
				const request = new AbortController();

				await invoke(
					(selected) =>
						selected.transaction(async (tx) => {
							await tx.repository(legacy).create({ name: 'committed' });
							expect(repositoryRows).toEqual(['repository']);
						}),
					{ kind: 'command', signal: request.signal },
				);
				expect(repositoryRows).toEqual(['repository', 'committed']);
				expect(observerSignals).toHaveLength(2);
				expect(observerSignals[1]).not.toBe(request.signal);

				const created = await database.model(Contact).findOrFail(1);

				await created.forceDelete();
				await database.repository(legacy).forceDeleteById(2);
				expect(deletedKeys).toEqual([{ id: 1 }, { id: 2 }]);
			},
		);
	}, 'b4_listeners');
});
