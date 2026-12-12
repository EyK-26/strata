import { expect, test } from 'bun:test';

import { CORE_EXECUTION_CONTEXT_TOKEN } from '@getstrata/core/contracts/executionContext';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '@getstrata/core/contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import { resourceService } from '@getstrata/core/contracts/services';
import {
	createServiceToken,
	eraseServiceToken,
	type ServiceToken,
} from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { RawPool } from '@getstrata/core/database/driverPorts';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { DATABASE_MANAGER_TOKEN, DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

import { DATABASE_OWNERSHIP_TOKEN } from '../../src/core/database/ormInternal';
import { syntheticRepositoryPool } from '../helpers/boundRepositoryHarness';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

test('isolated config validates descriptors, selection and opaque tokens', () => {
	const token = createServiceToken<DatabaseSession>('private.operations');

	const definition = {
		default: 'main',
		connections: { main: UNOPENED_POSTGRES, operations: UNOPENED_POSTGRES },
	};

	let reads = 0;

	const getter = Object.defineProperty({ token }, 'connection', {
		enumerable: true,
		get() {
			reads++;

			return 'operations';
		},
	});

	for (const isolated of [
		null,
		[],
		new Map(),
		{},
		getter,
		{ connection: '', token },
		{ connection: 'missing', token },
		{ connection: 'main', token },
		{ connection: 'operations', token, extra: true },
		{ connection: 'operations', token, [Symbol('foreign')]: true },
		{ connection: 'operations', token: 'private.operations' },
		{ connection: 'operations', token: {} },
		...[
			DATABASE_SESSION_TOKEN,
			DATABASE_MANAGER_TOKEN,
			DATABASE_OWNERSHIP_TOKEN,
			CORE_EXECUTION_CONTEXT_TOKEN,
			CORE_EXECUTION_OPERATIONS_TOKEN,
			CORE_EXECUTION_OWNERSHIP_TOKEN,
		].map((reserved) => ({ connection: 'operations', token: reserved })),
	]) {
		expect(() => createDatabaseBindings({ ...definition, isolated } as never)).toThrow();
	}

	expect(reads).toBe(0);
	expect(() =>
		createDatabaseBindings({
			...definition,
			isolated: { connection: 'operations', token },
		}),
	).not.toThrow();
});

test('isolated sessions retain their snapshot and close each owned pool', async () => {
	// Equal labels do not imply equal authority.
	const token = createServiceToken<DatabaseSession>('core.database.session');

	const clone = createServiceToken<DatabaseSession>('core.database.session');

	const isolated = { connection: 'operations', token };

	const definition = {
		default: 'main',
		connections: {
			main: UNOPENED_POSTGRES,
			reporting: UNOPENED_POSTGRES,
			operations: UNOPENED_POSTGRES,
		},
		isolated,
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
			...syntheticRepositoryPool(
				{
					unsafe: async <T>() => [{ pool: name }] as T[],
				},
				'pgsql',
			),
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

	isolated.connection = 'main';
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
			expect(() => normal.connection('operations')).toThrow();
			const manager = scope.resolve(DATABASE_MANAGER_TOKEN);

			expect(() => manager.connection('operations')).toThrow();
			const isolatedPool = pools.get('core.database.pool.operations');

			if (!isolatedPool) {
				throw new Error('Expected the operations pool.');
			}

			expect(() => manager.configuredPool(isolatedPool)).toThrow();
			expect(operations.connection('operations')).toBe(operations);
			expect(() => operations.connection('main')).toThrow();
			expect(() => operations.connection('reporting')).toThrow();
			expect(await operations.execute({ text: 'SELECT 1', params: [] })).toEqual([
				{ pool: 'core.database.pool.operations' },
			]);
			expect(
				await normal.connection('reporting').execute({
					text: 'SELECT 1',
					params: [],
				}),
			).toEqual([{ pool: 'core.database.pool.reporting' }]);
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
	expect(closes).toHaveLength(3);
});

test('ordinary and isolated managers reject a shared raw pool', async () => {
	const token = createServiceToken<DatabaseSession>('private.operations');

	const declarations = createDatabaseBindings({
		default: 'main',
		connections: { main: UNOPENED_POSTGRES, operations: UNOPENED_POSTGRES },
		isolated: { connection: 'operations', token },
	});

	const pool = syntheticRepositoryPool({ unsafe: async () => [] }, 'pgsql');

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
		providers: [
			{
				name: 'require.isolated.manager',
				setup(scope) {
					// Resolving the private manager must also reject the aliased public resource.
					const manager = declarations.find(
						(entry) => entry.token.name === 'core.database.isolated.manager',
					);

					if (!manager) {
						throw new Error('Missing private manager');
					}

					scope.resolve(eraseServiceToken(manager.token));
				},
			},
		],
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
