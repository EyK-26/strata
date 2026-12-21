import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

	const { EventBus } = await import('@getstrata/core/events');

	const { APPLICATION_EVENT_BUS_TOKEN } = await import('../../src/bootstrap/events');

	const { valueService } = await import('@getstrata/core/contracts/services');

	const { createApplication } = await import('@getstrata/core/runtime/application');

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

test('named event listener dependencies and cancellation belong to the application subscription', async () => {
	const { defineEventListener } = await import('../../src/bootstrap/discoverListeners');

	const { APPLICATION_EVENT_BUS_TOKEN } = await import('../../src/bootstrap/events');

	const { valueService } = await import('@getstrata/core/contracts/services');

	const { createServiceToken } = await import('@getstrata/core/contracts/token');

	const { EventBus } = await import('@getstrata/core/events');

	const { createApplication } = await import('@getstrata/core/runtime/application');

	const bus = new EventBus();

	const label = createServiceToken<string>('fixture.event.label');

	const fixture = { label };

	const seen: Array<{ label: string; payload: unknown; signal: AbortSignal }> = [];

	const entered = Promise.withResolvers<void>();

	const release = Promise.withResolvers<void>();

	const cancelled = Promise.withResolvers<void>();

	const listener = defineEventListener('order.paid', {
		dependencies: fixture,
		async handle(payload, { signal }, { label }) {
			seen.push({ label, payload, signal });

			if (payload === 'drain') {
				signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
				entered.resolve();
				await release.promise;
			}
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
		const publisher = new AbortController();

		await bus.dispatch('order.paid', 2, publisher.signal);
		publisher.abort(new Error('Publisher cancelled'));
		await expect(bus.dispatch('order.paid', 3, publisher.signal)).rejects.toMatchObject({
			errors: [publisher.signal.reason],
		});
		expect(seen.map(({ label, payload }) => [label, payload])).toEqual([
			['owned', 1],
			['owned', 2],
		]);
		expect(seen[0]?.signal.aborted).toBe(false);
		expect(seen[1]?.signal.reason).toBe(publisher.signal.reason);

		const delivery = bus.dispatch('order.paid', 'drain');

		await entered.promise;
		const stop = owner.stop();

		await cancelled.promise;
		expect(owner.state.phase).toBe('stopping');
		release.resolve();
		await delivery;
		await stop;
	} finally {
		release.resolve();
		await owner.stop();
	}
	await bus.dispatch('order.paid', 3);
	expect(seen).toHaveLength(3);
	expect(seen[0]?.signal.aborted).toBe(true);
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
