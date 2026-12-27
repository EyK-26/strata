import { expect, test } from 'bun:test';

import { CORE_EXECUTION_CONTEXT_TOKEN } from '#core/contracts/executionContext';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '#core/contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '#core/contracts/executionOwnership';
import { resourceService } from '#core/contracts/services';
import { createServiceToken, type ServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import type { DatabaseConnectionOptions, RawPool } from '#core/database/driverPorts';
import type { DatabaseSession } from '#core/database/session';
import { DATABASE_MANAGER_TOKEN, DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import { DATABASE_OWNERSHIP_TOKEN } from '../../src/core/database/ormInternal';
import { syntheticTablePool } from '../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

test('isolated config validates descriptors, selection and opaque tokens', () => {
	const token = createServiceToken<DatabaseSession>('private.operations');

	const definition = { main: UNOPENED_POSTGRES };

	let reads = 0;

	const getter = Object.defineProperty({ token }, 'connection', {
		enumerable: true,
		get() {
			reads++;

			return UNOPENED_POSTGRES;
		},
	});

	const connection = UNOPENED_POSTGRES;

	for (const operations of [
		null,
		[],
		new Map(),
		{},
		getter,
		{ connection },
		{ token },
		{ connection: 'main', token },
		{ connection: { url: '' }, token },
		{ connection, token, extra: true },
		{ connection, token, [Symbol('foreign')]: true },
		{ connection, token: 'private.operations' },
		{ connection, token: {} },
		...[
			DATABASE_SESSION_TOKEN,
			DATABASE_MANAGER_TOKEN,
			DATABASE_OWNERSHIP_TOKEN,
			CORE_EXECUTION_CONTEXT_TOKEN,
			CORE_EXECUTION_OPERATIONS_TOKEN,
			CORE_EXECUTION_OWNERSHIP_TOKEN,
		].map((reserved) => ({ connection, token: reserved })),
	]) {
		expect(() => createDatabaseBindings({ ...definition, operations } as never)).toThrow();
	}

	expect(reads).toBe(0);
	expect(() =>
		createDatabaseBindings({ ...definition, operations: { connection, token } }),
	).not.toThrow();
});

test('isolated sessions retain their snapshot and close each owned pool', async () => {
	// Equal labels do not imply equal authority.
	const token = createServiceToken<DatabaseSession>('core.database.session');

	const clone = createServiceToken<DatabaseSession>('core.database.session');

	const isolated = { connection: UNOPENED_POSTGRES, token };

	const definition: { main: DatabaseConnectionOptions; operations: typeof isolated } = {
		main: UNOPENED_POSTGRES,
		operations: isolated,
	};

	const declarations = createDatabaseBindings(definition);

	const opens: string[] = [];

	const closes: string[] = [];

	const pools = new Map<string, RawPool>();

	const overrides = declarations.flatMap((entry) => {
		if (entry.kind !== 'resource') {
			return [];
		}

		const name = entry.token.name;

		const pool: RawPool = {
			...syntheticTablePool({
				unsafe: async <T>() => [{ pool: name }] as T[],
			}),
			close: () => {
				closes.push(name);
			},
		};

		pools.set(name, pool);

		return [
			resourceService(entry.token as ServiceToken<RawPool>, {
				lifetime: 'application',
				dependencies: entry.dependencies,
				create: () => ({
					name,
					open: () => {
						opens.push(name);

						return { ok: true, value: pool };
					},
					close: (owned) => owned.close(),
				}),
			}),
		];
	});

	definition.main = { url: 'postgres://strata@127.0.0.1:1/mutated' };
	isolated.token = clone;
	const app = createApplication({
		providers: [
			{
				name: 'isolated.requires.execution',
				setup(scope) {
					expect(() => scope.resolve(token)).toThrow();
				},
			},
		],
		services: declarations,
		overrides,
	});

	let saved: DatabaseSession | undefined;

	try {
		await app.start();
		await app.run(async (scope) => {
			const normal = scope.resolve(DATABASE_SESSION_TOKEN);

			const operations = scope.resolve(token);

			saved = operations;
			expect(operations).toBe(scope.resolve(token));
			expect(operations).not.toBe(normal);
			expect(() => scope.resolve(clone)).toThrow();
			const manager = scope.resolve(DATABASE_MANAGER_TOKEN);

			const isolatedPool = pools.get('core.database.pool.operations');

			if (!isolatedPool) {
				throw new Error('Expected the operations pool.');
			}

			expect(() => manager.configuredPool(isolatedPool)).toThrow();
			expect(await operations.execute({ text: 'SELECT 1', params: [] })).toEqual([
				{ pool: 'core.database.pool.operations' },
			]);
			expect(await normal.execute({ text: 'SELECT 1', params: [] })).toEqual([
				{ pool: 'core.database.pool.main' },
			]);
		});

		if (!saved) {
			throw new Error('Expected the captured session.');
		}

		await expect(saved.execute({ text: 'SELECT 1', params: [] })).rejects.toThrow();
	} finally {
		const stopped = await app.stop();

		expect(stopped.successful).toBe(true);
		expect(stopped.snapshot.retainedResources).toEqual([]);
	}
	expect(opens.sort()).toEqual([...pools.keys()].sort());
	expect(closes.sort()).toEqual(opens);
	await app.stop();
	expect(closes).toHaveLength(2);
});

test('the main and the operations database refuse to share one pool', async () => {
	const token = createServiceToken<DatabaseSession>('private.operations');

	const declarations = createDatabaseBindings({
		main: UNOPENED_POSTGRES,
		operations: { connection: UNOPENED_POSTGRES, token },
	});

	const pool = syntheticTablePool({ unsafe: async () => [] });

	let closes = 0;

	let admitted = false;

	const overrides = declarations.flatMap((entry) =>
		entry.kind === 'resource'
			? [
					resourceService(entry.token as ServiceToken<RawPool>, {
						lifetime: 'application',
						dependencies: entry.dependencies,
						create: () => ({
							name: entry.token.name,
							open: () => ({ ok: true, value: pool }),
							close: () => {
								closes++;
							},
						}),
					}),
				]
			: [],
	);

	const app = createApplication({
		providers: [],
		services: declarations,
		overrides,
		transports: [
			{
				name: 'not.admitted',
				setup() {
					admitted = true;
				},
			},
		],
	});

	try {
		await expect(app.start()).rejects.toThrow();
		expect(admitted).toBe(false);
	} finally {
		const stopped = await app.stop();

		expect(stopped.successful).toBe(true);
		expect(stopped.snapshot.retainedResources).toEqual([]);
		expect(
			stopped.snapshot.errors.some(
				(entry) =>
					entry.error instanceof Error &&
					Reflect.get(entry.error, 'code') === 'DATABASE_CONFIG_INVALID',
			),
		).toBe(true);
	}
	expect(closes).toBe(2);
});
