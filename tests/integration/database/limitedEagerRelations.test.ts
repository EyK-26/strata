import { expect, test } from 'bun:test';

import { defineTable } from '@getstrata/core/database/table';
import type { TableQuery } from '@getstrata/core/database/tableQuery';
import type { QueryOptions } from '@getstrata/core/database/types';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Child = {
	id: number;
	owner_id: number;
	kind: string;
	score: number;
	deleted_at: string | null;
};

type Pivot = { id: number; owner_id: number; child_id: number };

const childTable = defineTable<Child, 'id'>({
	name: 'limited_children',
	primaryKey: 'id',
	columns: ['id', 'owner_id', 'kind', 'score', 'deleted_at'],
	softDeletes: true,
});

const pivotTable = defineTable<Pivot, 'id'>({
	name: 'limited_pivot',
	primaryKey: 'id',
	columns: ['id', 'owner_id', 'child_id'],
});

async function fixture(
	check: (f: {
		children: TableQuery<Child, 'id'>;
		execute: (text: string) => Promise<unknown>;
		queries: string[];
		visible: (options: QueryOptions<Child>) => QueryOptions<Child>;
	}) => Promise<void>,
) {
	const queries: string[] = [];

	await withIsolatedBoundDatabase(
		'b1_limitedeager',
		{
			definition: {
				default: 'main',
			},
			observe: (statement) => queries.push(statement.text),
		},
		async (database) => {
			const execute = (text: string) => database.execute({ text, params: [] });

			// Schema-only fixtures; rows and relationship reads use typed table queries.
			await execute(
				'CREATE TABLE limited_children(id INTEGER PRIMARY KEY,owner_id INTEGER,kind TEXT,score INTEGER,deleted_at TEXT)',
			);
			await execute(
				'CREATE TABLE limited_pivot(id INTEGER PRIMARY KEY,owner_id INTEGER,child_id INTEGER)',
			);
			const children = database.table(childTable),
				pivot = database.table(pivotTable);

			for (let id = 1; id <= 7; id++) {
				const owner_id = id <= 3 || id === 7 ? 1 : 2;

				await children.create({
					id,
					owner_id,
					kind: id % 3 === 0 ? 'drop' : 'keep',
					score: id % 3 === 0 ? 99 : id % 3,
					deleted_at: id === 7 ? '2026-01-01' : null,
				});
				await pivot.create({ id, owner_id, child_id: id });
			}

			queries.length = 0;

			await check({
				children,
				execute,
				queries,
				visible: ({ select, ...options }) => ({
					select,
					...database
						.table(childTable)
						.where({ kind: 'keep' })
						.protectWhere()
						.withOptions(options)
						.getOptions(),
				}),
			});
		},
	);
}

const parents = [{ id: 1 }, { id: 2 }, { id: 3 }];

for (const relation of ['many', 'morph', 'through', 'pivot'] as const) {
	test(`${relation} eager bounds are per owner, scoped, stable and database-bounded`, async () => {
		await fixture(async ({ children, queries, visible }) => {
			const options = visible({
				limit: 1,
				offset: 1,
				orderBy: { score: 'DESC' },
				whereNodes: [{ kind: 'and', where: { kind: 'keep' } }],
			});

			const result =
				relation === 'many'
					? await children.loadHasManyForParents(
							parents,
							{ type: 'hasMany', name: 'items', localKey: 'id', foreignKey: 'owner_id' },
							options,
						)
					: relation === 'morph'
						? await children.loadMorphManyForParents(
								parents,
								{
									type: 'morphMany',
									name: 'items',
									localKey: 'id',
									morphTypeKey: 'kind',
									morphIdKey: 'owner_id',
									morphType: 'keep',
								},
								options,
							)
						: relation === 'through'
							? await children.loadHasManyThroughForParents(
									parents,
									{
										type: 'hasManyThrough',
										name: 'items',
										localKey: 'id',
										throughTable: 'limited_pivot',
										firstKey: 'owner_id',
										secondLocalKey: 'child_id',
										secondKey: 'id',
									},
									options,
								)
							: await children.loadBelongsToManyForParents<
									{ id: number },
									Child,
									Pivot,
									'id',
									'id',
									'owner_id',
									'child_id'
								>(
									parents,
									{
										type: 'belongsToMany',
										name: 'items',
										pivotTable: 'limited_pivot',
										parentKey: 'id',
										relatedKey: 'id',
										foreignPivotKey: 'owner_id',
										relatedPivotKey: 'child_id',
									},
									children,
									options,
								);

			expect(parents.map((parent) => result.get(parent.id)?.map((child) => child.id))).toEqual([
				[1],
				[4],
				[],
			]);
			expect(queries).toHaveLength(relation === 'pivot' ? 2 : 1);
			expect(queries.at(-1)).toContain('ROW_NUMBER()');

			expect(queries.filter((query) => query.includes('"limited_children"'))).toHaveLength(1);

			for (const rows of result.values()) {
				for (const row of rows) {
					expect(
						Object.keys(row).some(
							(key) => key.startsWith('__strata_') || key === '__through_parent_id',
						),
					).toBe(false);
				}
			}
		});
	});
}

test('limited relation applies an explicitly selected qualified predicate', async () => {
	await fixture(async ({ children, queries, visible }) => {
		const result = await children.loadHasManyForParents(
			parents,
			{ type: 'hasMany', name: 'items', localKey: 'id', foreignKey: 'owner_id' },
			visible({ limit: 2, orderBy: { score: 'DESC' } }),
		);

		expect([...result.values()].map((rows) => rows.map((row) => row.kind))).toEqual([
			['keep', 'keep'],
			['keep', 'keep'],
			[],
		]);
		expect(queries).toHaveLength(1);
	});
});

test('zero limit returns no eager rows for any parent', async () => {
	await fixture(async ({ children, visible }) => {
		const result = await children.loadHasManyForParents(
			parents,
			{ type: 'hasMany', name: 'items', localKey: 'id', foreignKey: 'owner_id' },
			visible({ limit: 0 }),
		);

		expect([...result.values()]).toEqual([[], [], []]);
	});
});
for (const options of [
	{ limit: 1, groupBy: ['owner_id'] },
	{ limit: 1, having: { score: 1 } },
	{ limit: -1 },
	{ limit: Number.MAX_SAFE_INTEGER, offset: 1 },
	{
		limit: 1,
		select: [
			{
				kind: 'column' as const,
				table: 'limited_children',
				column: 'id',
				as: '__strata_eager_row_number',
			},
		],
	},
]) {
	test(`limited relation rejects invalid or unsupported bounds ${JSON.stringify(options)}`, async () => {
		await fixture(async ({ children, visible }) => {
			const read = children.loadHasManyForParents(
				parents,
				{ type: 'hasMany', name: 'items', localKey: 'id', foreignKey: 'owner_id' },
				visible(options),
			);

			await expect(read).rejects.toThrow();
		});
	});
}

test('offset-only eager bounds and default tie ordering preserve the caller options', async () => {
	await fixture(async ({ children, queries, visible }) => {
		const options = visible({
			offset: 1,
			orderBy: [{ column: 'score', direction: 'DESC' }],
		});

		const snapshot = structuredClone(options);

		const result = await children.loadHasManyForParents(
			parents,
			{ type: 'hasMany', name: 'items', localKey: 'id', foreignKey: 'owner_id' },
			options,
		);

		expect(parents.map((parent) => result.get(parent.id)?.map((row) => row.id))).toEqual([
			[1],
			[4],
			[],
		]);
		expect(options).toEqual(snapshot);
		expect(queries).toHaveLength(1);
	});
});

const items = { type: 'hasMany', name: 'items', localKey: 'id', foreignKey: 'owner_id' } as const;

const owner = { type: 'belongsTo', name: 'owner', foreignKey: 'owner_id', ownerKey: 'id' } as const;

const throughItems = {
	type: 'hasManyThrough',
	name: 'items',
	localKey: 'id',
	throughTable: 'limited_pivot',
	firstKey: 'owner_id',
	secondLocalKey: 'child_id',
	secondKey: 'id',
} as const;

for (const limit of [undefined, 2]) {
	test(`through owner aliases must survive PostgreSQL identifier truncation (limit: ${limit})`, async () => {
		await fixture(async ({ children, queries }) => {
			const load = (throughParentKey: string) =>
				children.loadHasManyThroughForParents(
					parents,
					{ ...throughItems, throughParentKey },
					{ limit, orderBy: { id: 'asc' } },
				);

			await expect(load('x'.repeat(64))).rejects.toThrow('63 bytes');
			expect(queries).toHaveLength(0);
			const key = 'x'.repeat(63);

			const result = await load(key);

			expect(result).toEqual(await load('parent_id'));
			expect(result.get(1)?.[0]?.id).toBe(1);
			expect(result.get(1)?.[0]).not.toHaveProperty(key);
		});
	});

	test(`through owner aliases cannot overwrite declared far columns (limit: ${limit})`, async () => {
		await fixture(async ({ children, queries }) => {
			for (const throughParentKey of ['id', 'kind']) {
				await expect(
					children.loadHasManyThroughForParents(
						parents,
						{ ...throughItems, throughParentKey },
						{ limit },
					),
				).rejects.toThrow(`Reserved eager relation column: ${throughParentKey}`);
				expect(queries).toHaveLength(0);
			}
		});
	});

	test(`through owner aliases cannot overwrite nested eager aliases (limit: ${limit})`, async () => {
		await fixture(async ({ children, queries }) => {
			for (const throughParentKey of [undefined, 'source_parent']) {
				const alias = throughParentKey ?? '__through_parent_id';

				const target = children.clone().withHasMany(alias, items, children);

				await expect(
					target.loadHasManyThroughForParents(
						parents,
						{ ...throughItems, throughParentKey },
						{ limit },
					),
				).rejects.toThrow(`Reserved eager relation alias: ${alias}`);
				expect(queries).toHaveLength(0);
			}

			const target = children.clone().withHasMany('nested', items, children);

			const result = await target.loadHasManyThroughForParents(
				parents,
				{ ...throughItems, throughParentKey: 'source_parent' },
				{ limit, orderBy: { id: 'asc' } },
			);

			const first = result.get(1)?.[0];

			expect(first).toMatchObject({ id: 1, nested: [{ id: 1 }, { id: 2 }, { id: 3 }] });
			expect(first).not.toHaveProperty('source_parent');
		});
	});
}

test('bounded pivot owner alias cannot overwrite a nested eager alias', async () => {
	await fixture(async ({ children, queries }) => {
		const alias = '__strata_pivot_parent_id';

		const target = children.clone().withHasMany(alias, items, children);

		const relation = {
			type: 'belongsToMany',
			name: 'items',
			pivotTable: 'limited_pivot',
			parentKey: 'id',
			relatedKey: 'id',
			foreignPivotKey: 'owner_id',
			relatedPivotKey: 'child_id',
		} as const;

		const load = (plan: TableQuery<Child, 'id'>) =>
			children.loadBelongsToManyForParents<
				{ id: number },
				Child,
				Pivot,
				'id',
				'id',
				'owner_id',
				'child_id'
			>(parents, relation, plan);

		await expect(load(target.clone().limit(2))).rejects.toThrow(
			`Reserved eager relation alias: ${alias}`,
		);
		await expect(
			load(target.clone().join('limited_children.id', 'limited_pivot.child_id').limit(2)),
		).rejects.toThrow(`Reserved eager relation alias: ${alias}`);
		expect(queries).toHaveLength(0);

		const unbounded = await load(target.orderBy({ id: 'asc' }));

		expect(unbounded.get(1)?.[0]).toMatchObject({
			id: 1,
			[alias]: [{ id: 1 }, { id: 2 }, { id: 3 }],
		});
	});
});

test('a configured child plan keeps predicates, soft deletes, nested loads and per-owner ordering', async () => {
	await fixture(async ({ children, queries }) => {
		const target = children
			.clone()
			.where({ kind: 'keep' })
			.withTrashed()
			.orderBy({ id: 'desc' })
			.limit(2)
			.withBelongsTo('owner', owner, children.clone().where({ kind: 'keep' }).limit(1));

		const read = children
			.clone()
			.where({ owner_id: 1 })
			.orderBy({ id: 'asc' })
			.withHasMany('active', items, target, {
				limit: 1,
				whereNodes: [
					{ kind: 'and', where: { score: 1 } },
					{ kind: 'or', where: { score: 99 } },
				],
			});

		target.where({ id: -1 }).limit(0);
		const rows = await read.get();

		expect(rows.map((row) => row.active)).toEqual([
			[
				{
					id: 7,
					owner_id: 1,
					kind: 'keep',
					score: 1,
					deleted_at: '2026-01-01',
					owner: rowsWithoutRelations(1),
				},
			],
			[
				{
					id: 4,
					owner_id: 2,
					kind: 'keep',
					score: 1,
					deleted_at: null,
					owner: rowsWithoutRelations(2),
				},
			],
			[],
		]);
		expect(queries).toHaveLength(3);
		expect(queries[1]).toContain(
			'ROW_NUMBER() OVER (PARTITION BY "limited_children"."owner_id" ORDER BY "limited_children"."id" DESC)',
		);
		expect(queries[1]).toContain('"limited_children"."kind" =');
		expect(queries[1]).not.toContain('"deleted_at" IS NULL');
		expect(queries[2]).toContain('"limited_children"."deleted_at" IS NULL');
	});
});
function rowsWithoutRelations(id: number) {
	return { id, owner_id: 1, kind: 'keep', score: id, deleted_at: null };
}

test('direct relationship reads use their target plan and reject ambiguous owner state', async () => {
	await fixture(async ({ children, queries }) => {
		const target = children.clone().onlyTrashed().orderBy({ id: 'desc' });

		expect(
			(await target.findByHasManyRelation<{ id: number }, 'id', 'owner_id'>(items, 1)).map(
				(row) => row.id,
			),
		).toEqual([7]);
		expect(
			(await target.loadHasManyForParents(parents, items)).get(1)?.map((row) => row.id),
		).toEqual([7]);
		const rows = [rowsWithoutRelations(1), { ...rowsWithoutRelations(2), owner_id: 2 }];

		const parent = children.clone().where({ id: 2 });

		const result = children.loadBelongsToForParents(rows, owner, parent);

		parent.limit(0);
		expect([...(await result).keys()]).toEqual([2]);
		const count = queries.length;

		await expect(target.loadBelongsToForParents(rows, owner, children)).rejects.toThrow('fresh');
		expect(queries).toHaveLength(count);
	});
});

test('through and pivot targets keep predicates and ordering with or without windowing', async () => {
	await fixture(async ({ children, queries }) => {
		const through = {
			type: 'hasManyThrough',
			name: 'through',
			localKey: 'id',
			throughTable: 'limited_pivot',
			firstKey: 'owner_id',
			secondLocalKey: 'child_id',
			secondKey: 'id',
		} as const;

		const pivot = {
			type: 'belongsToMany',
			name: 'pivot',
			pivotTable: 'limited_pivot',
			parentKey: 'id',
			relatedKey: 'id',
			foreignPivotKey: 'owner_id',
			relatedPivotKey: 'child_id',
		} as const;

		const target = children.clone().where({ kind: 'keep' }).orderBy({ id: 'desc' });

		const data = await children
			.clone()
			.where({ owner_id: 1 })
			.orderBy({ id: 'asc' })
			.withHasManyThrough('through', through, target)
			.withBelongsToMany<Child, Pivot, 'id', 'id', 'owner_id', 'child_id', 'allPivot'>(
				'allPivot',
				pivot,
				target,
			)
			.withBelongsToMany<Child, Pivot, 'id', 'id', 'owner_id', 'child_id', 'pivot'>(
				'pivot',
				pivot,
				target.clone().limit(1),
			)
			.get();

		expect(data.map((row) => row.through)).toEqual([
			[rowsWithoutRelations(2), rowsWithoutRelations(1)],
			[
				{ ...rowsWithoutRelations(2), id: 5, owner_id: 2 },
				{ ...rowsWithoutRelations(1), id: 4, owner_id: 2 },
			],
			[],
		]);
		expect(data.map((row) => row.allPivot)).toEqual(data.map((row) => row.through));
		expect(data.map((row) => row.pivot)).toEqual([
			[rowsWithoutRelations(2)],
			[{ ...rowsWithoutRelations(2), id: 5, owner_id: 2 }],
			[],
		]);
		expect(queries.some((sql) => sql.endsWith('ORDER BY "limited_children"."id" DESC'))).toBe(true);
		await expect(
			children.clone().lockForUpdate().loadHasManyThroughForParents(parents, through),
		).rejects.toThrow('row locks');
		expect(() =>
			children.withHasMany('ambiguous', items, target, { orderBy: { score: 'asc' } }),
		).toThrow('either');
	});
});

test('morph targets intersect type overrides, shared filters and the snapshotted query', async () => {
	await fixture(async ({ children, queries }) => {
		const targets = new Map([
			['keep', children.clone().where({ id: 1 })],
			['drop', children.clone().where({ id: 2 })],
		]);

		const relation = {
			type: 'morphTo',
			name: 'subject',
			morphTypeKey: 'kind',
			morphIdKey: 'owner_id',
		} as const;

		const read = children
			.clone()
			.orderBy({ id: 'asc' })
			.withMorphTo(
				'subject',
				relation,
				targets,
				{ whereNodes: [{ kind: 'and', where: { kind: 'keep' } }] },
				new Map([['drop', { where: { score: 2 } }]]),
			);

		targets.clear();
		const rows = await read.get();

		expect(rows.map((row) => row.subject)).toEqual([
			rowsWithoutRelations(1),
			rowsWithoutRelations(1),
			undefined,
			undefined,
			undefined,
			rowsWithoutRelations(2),
		]);
		expect(queries).toHaveLength(3);
		expect(queries[2]).toContain('"limited_children"."score" =');
	});
});

test('morph-one eager, batch and reverse reads honor the supplied target', async () => {
	await fixture(async ({ children }) => {
		const one = {
			type: 'morphOne',
			name: 'featured',
			localKey: 'id',
			morphTypeKey: 'kind',
			morphIdKey: 'owner_id',
			morphType: 'keep',
		} as const;

		const target = children.clone().where({ score: 2 }).orderBy({ id: 'desc' });

		const data = await children
			.clone()
			.where({ owner_id: 1 })
			.orderBy({ id: 'asc' })
			.withMorphOne('featured', one, target)
			.get();

		const direct = await target.loadMorphOneForParents(parents, one);

		expect([...direct.values()]).toEqual([
			rowsWithoutRelations(2),
			{ ...rowsWithoutRelations(2), id: 5, owner_id: 2 },
			undefined,
		]);
		expect(data.map((row) => row.featured)).toEqual([...direct.values()]);
		const reverse = await children.loadMorphToForChildren(
			data,
			{ type: 'morphTo', name: 'subject', morphTypeKey: 'kind', morphIdKey: 'owner_id' },
			new Map([['keep', target]]),
		);

		expect(reverse.size).toBe(0);
	});
});

test('unbounded pivot loads keep SQL order and consume each membership once when a join repeats targets', async () => {
	await fixture(async ({ children, queries }) => {
		const targets = children
			.clone()
			.where({ kind: 'keep' })
			.join('limited_children.owner_id', 'limited_pivot.owner_id')
			.orderBy({ id: 'desc' });

		const data = await children.loadBelongsToManyForParents<
			{ id: number },
			Child,
			Pivot,
			'id',
			'id',
			'owner_id',
			'child_id'
		>(
			parents,
			{
				type: 'belongsToMany',
				name: 'items',
				pivotTable: 'limited_pivot',
				parentKey: 'id',
				relatedKey: 'id',
				foreignPivotKey: 'owner_id',
				relatedPivotKey: 'child_id',
			},
			targets,
		);

		expect(queries).toHaveLength(2);
		expect(queries[1]).toContain('INNER JOIN "limited_pivot"');
		expect([...data.values()].map((group) => group.map((row) => row.id))).toEqual([
			[2, 1],
			[5, 4],
			[],
		]);
	});
});

for (const joinPivot of [false, true]) {
	test(`bounded pivot loads apply offsets and limits to memberships after joined targets are deduplicated (pivot join: ${joinPivot})`, async () => {
		await fixture(async ({ children, execute, queries }) => {
			await execute(
				'INSERT INTO limited_pivot (id, owner_id, child_id) VALUES (8, 2, 1), (9, 2, 5)',
			);
			await execute('CREATE TABLE limited_votes(child_id INTEGER, priority INTEGER)');
			await execute(
				'INSERT INTO limited_votes VALUES (1, 50), (1, 10), (2, 30), (2, 20), (3, 100), (4, 20), (4, 10), (5, 40), (5, 10), (7, 100)',
			);

			const relation = {
				type: 'belongsToMany',
				name: 'items',
				pivotTable: 'limited_pivot',
				parentKey: 'id',
				relatedKey: 'id',
				foreignPivotKey: 'owner_id',
				relatedPivotKey: 'child_id',
			} as const;

			const target = children
				.clone()
				.where({ kind: 'keep' })
				.join('limited_children.id', 'limited_votes.child_id')
				.orderBy({ column: 'limited_votes.priority' as keyof Child, direction: 'desc' });

			if (joinPivot) {
				target.join('limited_children.id', 'limited_pivot.child_id');
			}

			const load = async (plan: TableQuery<Child, 'id'>) => {
				queries.length = 0;
				const result = await children.loadBelongsToManyForParents<
					{ id: number },
					Child,
					Pivot,
					'id',
					'id',
					'owner_id',
					'child_id'
				>(parents, relation, plan);

				expect(queries).toHaveLength(2);
				for (const rows of result.values()) {
					for (const row of rows) {
						expect(Object.keys(row).sort()).toEqual([
							'deleted_at',
							'id',
							'kind',
							'owner_id',
							'score',
						]);
					}
				}

				return [...result.values()].map((rows) => rows.map((row) => row.id));
			};

			const unbounded = await load(target);

			expect(unbounded).toEqual([[1, 2], [1, 5, 5, 4], []]);
			expect(await load(target.clone().limit(10))).toEqual(unbounded);
			expect(queries[1]).toContain('ROW_NUMBER()');
			expect(await load(target.clone().limit(2))).toEqual(
				unbounded.map((rows) => rows.slice(0, 2)),
			);
			expect(await load(target.clone().offset(1).limit(2))).toEqual(
				unbounded.map((rows) => rows.slice(1, 3)),
			);
			expect(await load(target.clone().offset(2))).toEqual(unbounded.map((rows) => rows.slice(2)));
		});
	});
}
