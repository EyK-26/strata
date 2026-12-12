import { describe, expect, test as bunTest } from 'bun:test';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineRepository } from '@getstrata/core/database/definitions';
import { defineModel, Model } from '@getstrata/core/database/model';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

class PivotTag extends Model<{ id: number }, 'id'> {}

class PivotUser extends Model<{ id: number }, 'id'> {
	tags() {
		return this.belongsToMany(tagDefinition, 'pivot_links', 'user_id', 'tag_id');
	}
}

const tags = defineRepository({
	name: 'pivot.tags',
	table: defineTable<{ id: number }, 'id'>({
		name: 'pivot_tags',
		primaryKey: 'id',
		columns: ['id'],
	}),
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

const users = defineRepository({
	name: 'pivot.users',
	table: defineTable<{ id: number }, 'id'>({
		name: 'pivot_users',
		primaryKey: 'id',
		columns: ['id'],
	}),
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

const tagDefinition = defineModel({
	name: 'PivotTag',
	repository: tags,
	dependencies: [] as const,
	attributes: {},
	construct: (state, binding) => new PivotTag(state, binding),
});

const userDefinition = defineModel({
	name: 'PivotUser',
	repository: users,
	dependencies: [] as const,
	attributes: {},
	construct: (state, binding) => new PivotUser(state, binding),
});

async function withFixture(
	work: (ports: {
		database: DatabaseSession;
		invoke: import('../../helpers/boundRepositoryHarness').DatabaseInvocation;
		db: { unsafe: <T>(text: string, params?: readonly unknown[]) => Promise<readonly T[]> };
		user: (explicit: boolean, selected?: DatabaseSession | TransactionSession) => PivotUser;
	}) => unknown,
) {
	return withIsolatedBoundDatabase(
		'b1_pivot',
		{
			definition: {
				default: 'main',
				repositories: [tags, users],
				models: [tagDefinition, userDefinition],
			},
			extraConnections: ['custom'],
		},
		async (database, invoke) => {
			const db = {
				unsafe: <T>(text: string, params: readonly unknown[] = []) =>
					database.execute<T>({ text, params }),
			};

			await db.unsafe(
				'CREATE TABLE pivot_links (user_id INTEGER, tag_id INTEGER CHECK(tag_id > 0), UNIQUE(user_id, tag_id))',
			);
			await database
				.connection('custom')
				.execute({ text: 'CREATE TABLE pivot_links (user_id INTEGER,tag_id INTEGER)', params: [] });
			const user = (
				explicit: boolean,
				selected: DatabaseSession | TransactionSession = explicit
					? database.connection('main')
					: database,
			) => selected.model(userDefinition).hydrate({ id: 1 });

			await work({ database, invoke, db, user });
		},
	);
}

function test(name: string, work: Parameters<typeof withFixture>[0], timeout?: number) {
	bunTest(name, () => withFixture(work), timeout);
}

describe('transactional pivot writes', () => {
	for (const explicit of [false, true]) {
		test(`nested pivot operations preserve the outer transaction (${explicit ? 'explicit' : 'default'})`, async ({
			database,
			user,
			db,
		}) => {
			await (async () => {
				await expect(
					database.transaction(async (transaction) => {
						const model = user(explicit, transaction);

						await model.tags().attach([1, 2]);
						await model.tags().toggle([1, 3]);
						throw new Error('outer rollback');
					}),
				).rejects.toThrow('outer rollback');
				expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
			})();
		});
		test(`caught toggle failure rolls back its deletion (${explicit ? 'explicit' : 'default'})`, async ({
			database,
			user,
			db,
		}) => {
			await (async () => {
				const model = user(explicit);

				await model.tags().attach(1);
				await database.transaction(async (transaction) => {
					const model = user(explicit, transaction);

					await expect(model.tags().toggle([1, -1])).rejects.toThrow();
					await model.tags().attach(2);
				});
				expect(await db.unsafe('SELECT tag_id FROM pivot_links ORDER BY tag_id')).toEqual([
					{ tag_id: 1 },
					{ tag_id: 2 },
				]);
			})();
		});
	}

	test('equivalent numeric/string/bigint IDs retain sequential toggle semantics', async ({
		user,
		db,
	}) => {
		await (async () => {
			const model = user(true);

			await model.tags().toggle([2, '2']);
			expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
			await model.tags().toggle([2n, '2', 2]);
			expect(await db.unsafe('SELECT tag_id FROM pivot_links')).toEqual([{ tag_id: 2 }]);
		})();
	});
	test('empty writes do not open transactions and duplicate attach rolls back', async ({
		user,
		db,
	}) => {
		await (async () => {
			const model = user(true);

			await model.tags().attach([]);
			await model.tags().detach([]);
			await model.tags().toggle([]);
			await expect(model.tags().attach([1, 1])).rejects.toThrow();
			expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
		})();
	});
	test('integer coercions are compared by the database, including existing links', async ({
		user,
		db,
	}) => {
		await (async () => {
			const model = user(true);

			for (const alias of ['02', '+2', ' 2 ']) {
				await model.tags().toggle([2, alias]);
				expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
				await model.tags().attach(2);
				await model.tags().toggle(alias);
				expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
			}
		})();
	});
	test('text the database cannot read as an integer is rejected and leaves existing links', async ({
		user,
		db,
	}) => {
		await (async () => {
			const model = user(true);

			for (const alias of ['2.0', '2e0']) {
				await expect(model.tags().toggle([2, alias])).rejects.toThrow();
				expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
				await model.tags().attach(2);
				await expect(model.tags().toggle(alias)).rejects.toThrow();
				expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([{ user_id: 1, tag_id: 2 }]);
				await model.tags().detach(2);
			}
		})();
	});
	test('text IDs retain distinct padding and database collation semantics', async ({
		user,
		db,
	}) => {
		await (async () => {
			await db.unsafe('DROP TABLE pivot_links');
			// PostgreSQL has no built-in NOCASE: a nondeterministic ICU collation compares case-insensitively.
			await db.unsafe(
				"CREATE COLLATION nocase (provider = icu, locale = 'und-u-ks-level2', deterministic = false)",
			);
			await db.unsafe(
				'CREATE TABLE pivot_links (user_id INTEGER, tag_id TEXT COLLATE nocase, UNIQUE(user_id, tag_id))',
			);
			const model = user(true);

			await model.tags().toggle(['2', '02']);
			expect(await db.unsafe('SELECT tag_id FROM pivot_links ORDER BY tag_id')).toEqual([
				{ tag_id: '02' },
				{ tag_id: '2' },
			]);
			await model.tags().toggle(['alpha', 'ALPHA']);
			expect(await db.unsafe('SELECT tag_id FROM pivot_links ORDER BY tag_id')).toEqual([
				{ tag_id: '02' },
				{ tag_id: '2' },
			]);
		})();
	});
	test('an independent configured repository keeps its own connection', async ({
		database,
		invoke,
		user,
		db,
	}) => {
		const custom = database.connection('custom');

		await expect(
			database.transaction(async () => {
				await invoke(async (independent) => {
					const independentModel = user(true, independent.connection('custom'));

					await independentModel.tags().attach([1, 2]);
					await independentModel.tags().detach(2);
				});
				throw Error('configured rollback');
			}),
		).rejects.toThrow('configured rollback');
		expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
		expect(await custom.execute({ text: 'SELECT * FROM pivot_links', params: [] })).toEqual([
			{ user_id: 1, tag_id: 1 },
		]);
	});
	for (const type of ['TIMESTAMPTZ', 'BYTEA'] as const) {
		test(`sync retains equivalent ${type} keys without replacing pivot values`, async ({
			user,
			db,
		}) => {
			await db.unsafe('DROP TABLE pivot_links');
			await db.unsafe(
				`CREATE TABLE pivot_links (user_id INTEGER, tag_id ${type}, note TEXT, UNIQUE(user_id, tag_id))`,
			);
			const key =
				type === 'TIMESTAMPTZ' ? new Date('2026-01-02T03:04:05.000Z') : new Uint8Array([0, 1, 255]);

			const equivalent = key instanceof Date ? new Date(key.getTime()) : new Uint8Array(key);

			const model = user(true);

			await model.tags().withPivotValues({ note: 'original' }).attach(key);
			await model.tags().withPivotValues({ note: 'replacement' }).sync([equivalent]);
			const rows = await db.unsafe<{ tag_id: unknown; note: string }>(
				'SELECT tag_id, note FROM pivot_links',
			);

			expect(rows).toHaveLength(1);
			expect(rows[0]?.note).toBe('original');
			if (key instanceof Date) {
				expect(rows[0]?.tag_id).toBeInstanceOf(Date);
				expect((rows[0]?.tag_id as Date).toISOString()).toBe(key.toISOString());
			} else {
				expect(rows[0]?.tag_id).toBeInstanceOf(Uint8Array);
				expect(Array.from(rows[0]?.tag_id as Uint8Array)).toEqual(Array.from(key));
			}
		});
	}

	test('an oversized pivot row fails before writing and leaves the connection usable', async ({
		user,
		db,
	}) => {
		const values = Object.fromEntries(
			Array.from({ length: 65_534 }, (_, index) => [`column_${index}`, index]),
		);

		const model = user(true);

		await expect(model.tags().withPivotValues(values).attach(1)).rejects.toThrow(
			'Pivot data exceeds the PostgreSQL parameter limit.',
		);
		expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
		await model.tags().attach(2);
		expect(await db.unsafe('SELECT tag_id FROM pivot_links')).toEqual([{ tag_id: 2 }]);
	});

	test(
		'pivot inserts split at the parameter limit and roll back every chunk on later failure',
		async ({ user, db }) => {
			const model = user(true);

			const ids = Array.from({ length: 32_768 }, (_, index) => index + 1);

			await expect(model.tags().attach([...ids.slice(0, -1), -1])).rejects.toThrow();
			expect(await db.unsafe('SELECT * FROM pivot_links')).toEqual([]);
			await model.tags().attach(ids);
			expect(
				await db.unsafe(
					'SELECT COUNT(*)::INTEGER AS count, MIN(tag_id) AS first, MAX(tag_id) AS last FROM pivot_links',
				),
			).toEqual([{ count: ids.length, first: 1, last: ids.length }]);
		},
		15_000,
	);
});
