import { describe, expect, test } from 'bun:test';

import { defineModel, type ModelDefinition } from '#core/database/definitions';
import { DB, Model, op } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

import { assertRelatedTable } from '../../../src/core/database/tablePorts';
import { getTableBinding } from '../../../src/core/database/tableQuery';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type P = { id: number; child_id: number };

type C = { id: number; parent_id: number; active: number; deleted_at: string | null };

type T = { id: number; active: number; deleted_at: string | null };

type B = { id: number; parent_id: number; archived_at: string | null };

type F = { id: number; bridge_id: number; active: number; deleted_at: string | null };

type I = {
	id: number;
	imageable_type: string;
	imageable_id: number;
	active: number;
	deleted_at: string | null;
};

const parents = defineTable<P, 'id'>({
	name: 'scope_parents',
	primaryKey: 'id',
	columns: ['id', 'child_id'],
});

const children = defineTable<C, 'id'>({
	name: 'scope_children',
	primaryKey: 'id',
	columns: ['id', 'parent_id', 'active', 'deleted_at'],
	softDeletes: true,
});

const tags = defineTable<T, 'id'>({
	name: 'scope_tags',
	primaryKey: 'id',
	columns: ['id', 'active', 'deleted_at'],
	softDeletes: true,
});

const bridges = defineTable<B, 'id'>({
	name: 'scope_bridges',
	primaryKey: 'id',
	columns: ['id', 'parent_id', 'archived_at'],
	softDeletes: { column: 'archived_at' },
});

const far = defineTable<F, 'id'>({
	name: 'scope_far',
	primaryKey: 'id',
	columns: ['id', 'bridge_id', 'active', 'deleted_at'],
	softDeletes: true,
});

const images = defineTable<I, 'id'>({
	name: 'scope_images',
	primaryKey: 'id',
	columns: ['id', 'imageable_type', 'imageable_id', 'active', 'deleted_at'],
	softDeletes: true,
});

class ChildEntity extends Model<C, 'id'> {
	peers() {
		return this.hasMany(ChildDefinition, 'parent_id');
	}
	owner() {
		return this.belongsTo(ChildDefinition, 'parent_id');
	}
}

class TagEntity extends Model<T, 'id'> {}

class BridgeEntity extends Model<B, 'id'> {}

class FarEntity extends Model<F, 'id'> {}

class ImageEntity extends Model<I, 'id'> {
	imageable() {
		return this.morphTo({ parents: ParentDefinition, children: ChildDefinition }, 'imageable');
	}
}

class ParentEntity extends Model<P, 'id'> {
	shadowPivot() {
		return this.belongsToMany(ChildDefinition, 'scope_parents', 'id', 'child_id');
	}
	selfChildren() {
		return this.hasMany(ParentDefinition, 'child_id');
	}
	unrelated() {
		return { kind: 'hasMany', get: () => [] };
	}
	get computedLabel(): string {
		throw new Error('Relation resolution invoked an accessor.');
	}
	children() {
		return this.hasMany(ChildDefinition, 'parent_id');
	}
	newest() {
		return this.hasOne(ChildDefinition, 'parent_id').latestOfMany('active');
	}
	oldest() {
		return this.hasOne(ChildDefinition, 'parent_id').oldestOfMany();
	}
	firstChild() {
		return this.hasOne(ChildDefinition, 'parent_id');
	}
	lastChild() {
		return this.hasOne(ChildDefinition, 'parent_id').orderBy({ id: 'desc' });
	}
	child() {
		return this.belongsTo(ChildDefinition, 'child_id');
	}
	tags() {
		return this.belongsToMany(TagDefinition, 'scope_pivot', 'parent_id', 'tag_id');
	}
	far() {
		return this.hasManyThrough(FarDefinition, BridgeDefinition, 'parent_id', 'bridge_id');
	}
	images() {
		return this.morphMany(ImageDefinition, 'imageable');
	}
	image() {
		return this.morphOne(ImageDefinition, 'imageable');
	}
	filtered() {
		return this.children().where({ id: 1 });
	}
	rejected() {
		return this.children().where({ active: 0 });
	}
}

class HolderEntity extends Model<P, 'id'> {
	children() {
		return this.hasMany(EitherDefinition, 'parent_id');
	}
}

class JoinedHolderEntity extends Model<P, 'id'> {
	throughConflict() {
		return this.hasManyThrough(
			ThroughConflictDefinition,
			BridgeDefinition,
			'parent_id',
			'bridge_id',
		);
	}
	children() {
		return this.hasMany(JoinedDefinition, 'parent_id');
	}
	ambiguous() {
		return this.hasMany(AmbiguousDefinition, 'parent_id');
	}
}

const ParentDefinition: ModelDefinition<P, 'id', ParentEntity> = defineModel({
	name: 'parents',
	table: parents,
	dependencies: [],
	attributes: { timestamps: false },
	construct: (state, binding) => new ParentEntity(state, binding),
});

const ChildDefinition: ModelDefinition<C, 'id', ChildEntity> = defineModel({
	name: 'children',
	table: children,
	dependencies: [],
	attributes: { timestamps: false, guarded: [] },
	scopes: [(q) => q.where({ active: 1 })],
	construct: (state, binding) => new ChildEntity(state, binding),
});

const TagDefinition: ModelDefinition<T, 'id', TagEntity> = defineModel({
	name: 'tags',
	table: tags,
	dependencies: [],
	attributes: { timestamps: false },
	scopes: [(q) => q.where({ active: 1 })],
	construct: (state, binding) => new TagEntity(state, binding),
});

const BridgeDefinition: ModelDefinition<B, 'id', BridgeEntity> = defineModel({
	name: 'bridges',
	table: bridges,
	dependencies: [],
	attributes: { timestamps: false },
	construct: (state, binding) => new BridgeEntity(state, binding),
});

const FarDefinition: ModelDefinition<F, 'id', FarEntity> = defineModel({
	name: 'far',
	table: far,
	dependencies: [],
	attributes: { timestamps: false },
	scopes: [(q) => q.where({ active: 1 })],
	construct: (state, binding) => new FarEntity(state, binding),
});

const ImageDefinition: ModelDefinition<I, 'id', ImageEntity> = defineModel({
	name: 'images',
	table: images,
	dependencies: [],
	attributes: { timestamps: false },
	scopes: [(q) => q.where({ active: 1 })],
	construct: (state, binding) => new ImageEntity(state, binding),
});

const EitherDefinition: ModelDefinition<C, 'id', ChildEntity> = defineModel({
	name: 'Either',
	table: children,
	dependencies: [],
	attributes: { timestamps: false },
	scopes: [(q) => q.where({ id: 1 }).orWhere({ id: 3 })],
	construct: (state, binding) => new ChildEntity(state, binding),
});

const HolderDefinition: ModelDefinition<P, 'id', HolderEntity> = defineModel({
	name: 'Holder',
	table: parents,
	dependencies: [],
	attributes: { timestamps: false },
	construct: (state, binding) => new HolderEntity(state, binding),
});

const JoinedDefinition: ModelDefinition<C, 'id', ChildEntity> = defineModel({
	name: 'Joined',
	table: children,
	dependencies: [],
	attributes: { timestamps: false },
	scopes: [(q) => q.join('scope_children.id', 'scope_visibility.child_id').where({ active: 1 })],
	construct: (state, binding) => new ChildEntity(state, binding),
});

const AmbiguousDefinition: ModelDefinition<C, 'id', ChildEntity> = defineModel({
	name: 'Ambiguous',
	table: children,
	dependencies: [],
	attributes: { timestamps: false },
	scopes: [(q) => q.join('scope_children.parent_id', 'scope_parents.id')],
	construct: (state, binding) => new ChildEntity(state, binding),
});

const ThroughConflictDefinition: ModelDefinition<F, 'id', FarEntity> = defineModel({
	name: 'ThroughConflict',
	table: far,
	dependencies: [],
	attributes: { timestamps: false },
	scopes: [(q) => q.join('scope_far.bridge_id', 'scope_bridges.id')],
	construct: (state, binding) => new FarEntity(state, binding),
});

const JoinedHolderDefinition: ModelDefinition<P, 'id', JoinedHolderEntity> = defineModel({
	name: 'JoinedHolder',
	table: parents,
	dependencies: [],
	attributes: { timestamps: false },
	construct: (state, binding) => new JoinedHolderEntity(state, binding),
});

interface Trace {
	calls: number;
	sqlLog: string[];
}

function graph(database: DatabaseSession, trace: Trace) {
	return {
		database,
		trace,
		Parent: database.model(ParentDefinition),
		Child: database.model(ChildDefinition),
		Tag: database.model(TagDefinition),
		Bridge: database.model(BridgeDefinition),
		Far: database.model(FarDefinition),
		Image: database.model(ImageDefinition),
		Either: database.model(EitherDefinition),
		Holder: database.model(HolderDefinition),
		Joined: database.model(JoinedDefinition),
		Ambiguous: database.model(AmbiguousDefinition),
		ThroughConflict: database.model(ThroughConflictDefinition),
		JoinedHolder: database.model(JoinedHolderDefinition),
	};
}

async function withModels(work: (models: ReturnType<typeof graph>) => Promise<void>) {
	const trace: Trace = { calls: 0, sqlLog: [] };

	await withIsolatedBoundDatabase(
		'b1_relscopes',
		{
			definition: {
				default: 'main',

				models: [
					ParentDefinition,
					ChildDefinition,
					TagDefinition,
					BridgeDefinition,
					FarDefinition,
					ImageDefinition,
					EitherDefinition,
					HolderDefinition,
					JoinedDefinition,
					AmbiguousDefinition,
					ThroughConflictDefinition,
					JoinedHolderDefinition,
				],
			},
			observe: (statement) => {
				trace.calls++;
				trace.sqlLog.push(statement.text);
			},
		},
		async (database) => {
			for (const sql of [
				'CREATE TABLE scope_parents(id INTEGER PRIMARY KEY, child_id INTEGER)',
				'CREATE TABLE scope_children(id INTEGER PRIMARY KEY, parent_id INTEGER, active INTEGER, deleted_at TEXT)',
				'CREATE TABLE scope_tags(id INTEGER PRIMARY KEY, active INTEGER, deleted_at TEXT)',
				'CREATE TABLE scope_pivot(parent_id INTEGER, tag_id INTEGER)',
				'CREATE TABLE scope_bridges(id INTEGER PRIMARY KEY, parent_id INTEGER, archived_at TEXT)',
				'CREATE TABLE scope_far(id INTEGER PRIMARY KEY, bridge_id INTEGER, active INTEGER, deleted_at TEXT)',
				'CREATE TABLE scope_images(id INTEGER PRIMARY KEY, imageable_type TEXT, imageable_id INTEGER, active INTEGER, deleted_at TEXT)',
				'INSERT INTO scope_parents VALUES(1,1),(2,3),(3,2),(4,5)',
				"INSERT INTO scope_children VALUES(1,1,1,NULL),(2,1,0,NULL),(3,2,1,NULL),(4,3,0,NULL),(5,4,1,'deleted'),(9,99,1,NULL)",
				"INSERT INTO scope_tags VALUES(1,1,NULL),(2,0,NULL),(3,1,'deleted'),(4,1,NULL)",
				'INSERT INTO scope_pivot VALUES(1,1),(1,2),(1,3),(2,4)',
				"INSERT INTO scope_bridges VALUES(11,1,NULL),(12,2,NULL),(13,3,NULL),(14,3,'deleted'),(15,1,'deleted')",
				"INSERT INTO scope_far VALUES(1,11,1,NULL),(2,11,0,NULL),(3,12,1,NULL),(4,13,0,NULL),(5,11,1,'deleted'),(6,14,1,NULL),(7,15,1,NULL)",
				"INSERT INTO scope_images VALUES(1,'parents',1,1,NULL),(2,'parents',1,0,NULL),(3,'parents',2,1,NULL),(4,'other',1,1,NULL),(5,'parents',1,1,'deleted'),(6,'children',2,1,NULL),(7,'children',1,1,NULL)",
			]) {
				await database.execute({ text: sql, params: [] });
			}

			trace.calls = 0;
			trace.sqlLog = [];
			await work(graph(database, trace));
		},
	);
}

describe('related target model scopes', () => {
	test('hasOne eager bounds retain scope and ordering for every owner', async () => {
		await withModels(async ({ database, Parent, trace }) => {
			await database.execute({
				text: "INSERT INTO scope_children VALUES(10,1,1,NULL),(11,1,1,NULL),(12,2,1,NULL),(13,2,1,NULL),(98,1,0,NULL),(99,2,1,'deleted')",
				params: [],
			});
			trace.calls = 0;
			trace.sqlLog = [];
			const rows = await Parent.query()
				.orderBy({ id: 'asc' })
				.with('firstChild', 'lastChild')
				.get();

			expect(rows.map((row) => row.loaded<{ id: number }>('firstChild')?.id)).toEqual([
				1,
				3,
				undefined,
				undefined,
			]);
			expect(rows.map((row) => row.loaded<{ id: number }>('lastChild')?.id)).toEqual([
				11,
				13,
				undefined,
				undefined,
			]);
			expect(trace.calls).toBe(3);
			const windows = trace.sqlLog.filter((sql) => sql.includes('ROW_NUMBER()'));

			expect(windows).toHaveLength(2);
			for (const sql of windows) {
				expect(sql).toContain('PARTITION BY "scope_children"."parent_id"');
				expect(sql).toContain('"__strata_eager_row_number" <= 1');
				expect(sql).toContain('IS NULL');
				expect(sql).toContain('"scope_children"."active" =');
			}

			expect(windows.some((sql) => sql.includes('"scope_children"."id" DESC'))).toBe(true);
			const parent = await Parent.findOrFail(1);

			expect((await parent.lastChild().get())?.id).toBe(11);
			expect(await parent.firstChild().count()).toBe(3);
			await parent.load('lastChild');
			expect(parent.loaded<{ id: number }>('lastChild')?.id).toBe(11);
		});
	});

	test('resolving relations rejects persistence methods, accessors and lookalikes before SQL', async () => {
		await withModels(async ({ Parent, trace }) => {
			const parent = await Parent.findOrFail(1);

			trace.calls = 0;
			for (const name of ['save', 'delete', 'constructor', 'toString']) {
				expect(() => Parent.query().with(name as never)).toThrow('reserved');
				expect(() => Parent.query().whereHas(name as never)).toThrow('reserved');
				await expect(parent.load(name as never)).rejects.toThrow('reserved');
			}

			expect(() => Parent.query().with('computedLabel' as never)).toThrow('has no relation method');
			expect(() => Parent.query().with('unrelated' as never)).toThrow(
				'did not return a relation query',
			);
			expect(trace.calls).toBe(0);
		});
	});
	test('through reads exclude archived bridge rows before ranking and counting', async () => {
		await withModels(async ({ Parent }) => {
			const parent = await Parent.findOrFail(1);

			expect((await parent.far().orderBy({ id: 'desc' }).limit(1).get()).map((r) => r.id)).toEqual([
				1,
			]);
			expect((await parent.far().get()).map((r) => r.id)).toEqual([1]);
			expect(await (await Parent.findOrFail(3)).far().count()).toBe(0);
			expect((await Parent.query().whereHas('far').get()).map((r) => r.id)).toEqual([1, 2]);
		});
	});
	test('a captured belongsTo relation reads its original foreign key after the host changes', async () => {
		await withModels(async ({ Parent }) => {
			const parent = await Parent.findOrFail(1);

			const relation = parent.child().snapshot();

			parent.set('child_id', 3);
			expect((await relation.get())?.id).toBe(1);
			expect((await parent.child().get())?.id).toBe(3);
		});
	});
	test('lazy collections, singulars, aggregates and bindings retain visibility', async () => {
		await withModels(async ({ Parent }) => {
			const parent = await Parent.findOrFail(1);

			expect((await parent.children().get()).map((r) => r.id)).toEqual([1]);
			expect(await parent.children().count()).toBe(1);
			expect(await parent.children().pluck('id')).toEqual([1]);
			expect(await parent.children().value('id')).toBe(1);
			expect((await parent.firstChild().get())?.id).toBe(1);
			expect((await parent.child().get())?.id).toBe(1);
			expect(await parent.children().where({ parent_id: 2 }).get()).toEqual([]);
			expect(await parent.children().where({ id: 1 }).where({ id: 2 }).get()).toEqual([]);
			expect(await parent.rejected().get()).toEqual([]);
			expect(await (await Parent.findOrFail(3)).child().get()).toBeNull();
		});
	});
	test('pivot and through reads apply target scopes, operators and soft deletes', async () => {
		await withModels(async ({ Parent }) => {
			const parent = await Parent.findOrFail(1);

			expect((await parent.tags().get()).map((r) => r.id)).toEqual([1]);
			expect(await parent.tags().count()).toBe(1);
			expect(await parent.tags().where({ active: 0 }).count()).toBe(0);
			expect(
				(
					await parent
						.far()
						.where({ id: op({ gte: 1 }) })
						.get()
				).map((r) => r.id),
			).toEqual([1]);
			expect(await parent.far().where({ active: 0 }).count()).toBe(0);
		});
	});
	test('eager collection families batch across parents with one query per relation', async () => {
		await withModels(async ({ Parent, trace }) => {
			trace.calls = 0;
			const rows = await Parent.query()
				.where({ id: op({ in: [1, 2] }) })
				.with('children', 'tags', 'far', 'images')
				.get();

			expect(
				rows.map((r) => r.loaded<Array<{ id: unknown }>>('children')?.map((c) => c.id)),
			).toEqual([[1], [3]]);
			expect(rows.map((r) => r.loaded<Array<{ id: unknown }>>('tags')?.map((c) => c.id))).toEqual([
				[1],
				[4],
			]);
			expect(rows.map((r) => r.loaded<Array<{ id: unknown }>>('far')?.map((c) => c.id))).toEqual([
				[1],
				[3],
			]);
			expect(rows.map((r) => r.loaded<Array<{ id: unknown }>>('images')?.map((c) => c.id))).toEqual(
				[[1], [3]],
			);
			expect(trace.calls).toBe(6); // Parent + children + pivot/targets + through + images.
		});
	});
	test('eager singulars are per parent and related filters are not discarded', async () => {
		await withModels(async ({ Parent }) => {
			const rows = await Parent.query()
				.where({ id: op({ in: [1, 2, 3, 4] }) })
				.with('firstChild', 'child', 'image', 'filtered', 'rejected')
				.get();

			expect(rows.map((r) => r.loaded<{ id: unknown }>('firstChild')?.id)).toEqual([
				1,
				3,
				undefined,
				undefined,
			]);
			expect(rows.map((r) => r.loaded<{ id: unknown }>('child')?.id)).toEqual([
				1,
				3,
				undefined,
				undefined,
			]);
			expect(rows.map((r) => r.loaded<{ id: unknown }>('image')?.id)).toEqual([
				1,
				3,
				undefined,
				undefined,
			]);
			expect(
				rows.map((r) => r.loaded<Array<{ id: unknown }>>('filtered')?.map((c) => c.id)),
			).toEqual([[1], [], [], []]);
			expect(rows.every((r) => r.loaded<unknown[]>('rejected')?.length === 0)).toBe(true);
		});
	});
	test('existence, absence and projected counts use the same scoped rows', async () => {
		await withModels(async ({ Parent }) => {
			for (const name of [
				'children',
				'firstChild',
				'child',
				'tags',
				'far',
				'images',
				'image',
			] as const) {
				expect((await Parent.query().whereHas(name).get()).map((r) => r.id)).toEqual([1, 2]);
				expect((await Parent.query().doesntHave(name).get()).map((r) => r.id)).toEqual([3, 4]);
				const rows = await Parent.query().withCount(name, 'visible').get();

				// Model counts normalize the PostgreSQL bigint before hydration.
				expect(rows.map((r) => r.toObject().visible)).toEqual([1, 1, 0, 0]);
			}

			expect(await Parent.query().whereHas('rejected').get()).toEqual([]);
		});
	});
	test('a group filters by relations under their scopes, nested in the order written', async () => {
		await withModels(async ({ Parent }) => {
			const ids = async (query: ReturnType<typeof Parent.query>) =>
				(await query.orderBy({ id: 'asc' })).map((row) => row.id);

			// Child 4 is outside its scope, so parent 3 matches by its own id only.
			expect(
				await ids(
					Parent.query()
						.where({ id: op({ in: [1, 3, 4] }) })
						.where((group) =>
							group
								.where({ id: 3 })
								.orWhere((other) =>
									other.whereHas('children', (child) => child.where({ id: op({ in: [1, 4] }) })),
								),
						),
				),
			).toEqual([1, 3]);
			expect(
				await ids(
					Parent.query()
						.where((group) =>
							group.whereDoesntHave('children').whereNotNull('child_id').whereNotIn('id', [4]),
						)
						.orWhere((group) => group.where((inner) => inner.has('children').whereIn('id', [2]))),
				),
			).toEqual([2, 3]);
			expect(await ids(Parent.query().where((group) => group.doesntHave('children')))).toEqual([
				3, 4,
			]);
			// An empty group filters nothing.
			expect(await ids(Parent.query().where(() => {}))).toEqual([1, 2, 3, 4]);
			expect(() => Parent.query().where(async () => {})).toThrow('synchronous');
		});
	});

	test('morph-to batches each type and excludes hidden or unknown targets', async () => {
		await withModels(async ({ Image, trace }) => {
			expect(await (await Image.findOrFail(6)).imageable().get()).toBeNull();
			expect((await (await Image.findOrFail(7)).imageable().get())?.id).toBe(1);
			trace.calls = 0;
			const rows = await Image.query().with('imageable').get();

			expect(rows.map((r) => r.loaded<{ id: number }>('imageable')?.id)).toEqual([
				1,
				2,
				undefined,
				undefined,
				1,
			]);
			expect(trace.calls).toBe(3); // Images + one target query per known type.
			expect((await Image.query().whereHas('imageable').get()).map((r) => r.id)).toEqual([1, 3, 7]);
			expect(
				(await Image.query().withCount('imageable', 'visible').get()).map(
					(r) => r.toObject().visible,
				),
			).toEqual([1, 1, 0, 0, 1]);
		});
	});

	test('eager morphs skip null ids and all-null pivots never fetch unrelated targets', async () => {
		await withModels(async ({ database, Parent, Image, trace }) => {
			await database.execute({
				text: "INSERT INTO scope_images VALUES(8,'parents',NULL,1,NULL)",
				params: [],
			});
			await database.execute({ text: 'DELETE FROM scope_pivot WHERE parent_id = 1', params: [] });
			await database.execute({
				text: 'INSERT INTO scope_pivot VALUES(1,NULL)',
				params: [],
			});
			trace.calls = 0;
			const images = await Image.query().where({ id: 8 }).with('imageable').get();

			expect(images).toHaveLength(1);
			expect(images[0]?.loaded('imageable')).toBeUndefined();
			expect(trace.calls).toBe(1);

			trace.calls = 0;
			const parents = await Parent.query().where({ id: 1 }).with('tags').get();

			expect(parents).toHaveLength(1);
			expect(parents[0]?.loaded('tags')).toEqual([]);
			expect(trace.calls).toBe(2); // Parents + pivot; no target query for a null tag id.
		});
	});
	test('PostgreSQL placeholders preserve through and polymorphic parameter order', async () => {
		await withModels(async ({ Parent, Image, trace }) => {
			trace.sqlLog = [];
			const parent = await Parent.findOrFail(1);

			expect((await parent.tags().get()).map((row) => row.id)).toEqual([1]);
			expect(
				(
					await Parent.query()
						.where({ id: op({ in: [1, 2] }) })
						.with('far')
						.get()
				).map((row) => row.loaded<Array<{ id: unknown }>>('far')?.map((item) => item.id)),
			).toEqual([[1], [3]]);
			expect(
				(
					await Parent.query()
						.where({ id: 1 })
						.whereHas('far', (query) => query.where?.({ id: op({ gte: 1 }) }))
						.get()
				).map((row) => row.id),
			).toEqual([1]);
			expect(
				(
					await Image.query()
						.where({ id: op({ gt: 0 }) })
						.withCount('imageable', 'visible')
						.whereHas('imageable')
						.get()
				).map((row) => [row.id, row.toObject().visible]),
			).toEqual([
				[1, 1],
				[3, 1],
				[7, 1],
			]);

			expect(trace.sqlLog.some((sql) => /\$\d+/.test(sql))).toBe(true);
		});
	});
	test('OR scopes cannot escape relation keys in lazy, eager or existence queries', async () => {
		await withModels(async ({ Holder }) => {
			const first = await Holder.findOrFail(1);

			expect((await first.children().get()).map((row) => row.id)).toEqual([1]);
			expect(await first.children().where({ parent_id: 2 }).get()).toEqual([]);
			const eager = await Holder.query()
				.where({ id: op({ in: [1, 2] }) })
				.with('children')
				.get();

			expect(
				eager.map((row) => row.loaded<Array<{ id: unknown }>>('children')?.map((item) => item.id)),
			).toEqual([[1], [3]]);
			expect(
				(
					await Holder.query()
						.whereHas('children', (query) => query.where?.({ parent_id: 2 }))
						.get()
				).map((row) => row.id),
			).toEqual([2]);
		});
	});
	test('scope joins retain predicates and ambiguous existence joins fail closed', async () => {
		await withModels(async ({ JoinedHolder, database }) => {
			await database.execute({
				text: 'CREATE TABLE scope_visibility(child_id INTEGER)',
				params: [],
			});
			await database.execute({ text: 'INSERT INTO scope_visibility VALUES(1)', params: [] });

			expect(
				(await (await JoinedHolder.findOrFail(1)).children().get()).map((row) => row.id),
			).toEqual([1]);
			const eager = await JoinedHolder.query()
				.where({ id: op({ in: [1, 2] }) })
				.with('children')
				.get();

			expect(
				eager.map((row) => row.loaded<Array<{ id: unknown }>>('children')?.map((item) => item.id)),
			).toEqual([[1], []]);
			expect((await JoinedHolder.query().whereHas('children').get()).map((row) => row.id)).toEqual([
				1,
			]);
			expect(
				(await JoinedHolder.query().withCount('children', 'visible').get()).map(
					(row) => row.toObject().visible,
				),
			).toEqual([1, 0, 0, 0]);
			expect(() => JoinedHolder.query().whereHas('ambiguous')).toThrow('reserved relation table');
			expect(() => JoinedHolder.query().whereHas('throughConflict')).toThrow(
				'reserved relation table',
			);
			await expect((await JoinedHolder.findOrFail(1)).throughConflict().get()).rejects.toThrow(
				'through table twice',
			);
			await expect(JoinedHolder.query().with('throughConflict').get()).rejects.toThrow(
				'through table twice',
			);
		});
	});
});

describe('relation query terminals', () => {
	test('relations used after their session ends reject without running', async () => {
		let escaped: Array<{ get(): Promise<unknown> }> = [];

		await withModels(async ({ Parent, Image }) => {
			const parent = await Parent.findOrFail(1);

			const image = await Image.findOrFail(1);

			escaped = [
				parent.children(),
				parent.firstChild(),
				parent.child(),
				parent.tags(),
				parent.far(),
				parent.images(),
				parent.image(),
				image.imageable(),
			];
		});

		expect(escaped).toHaveLength(8);

		for (const relation of escaped) {
			await expect(Promise.resolve().then(() => relation.get())).rejects.toThrow();
		}
	});
	test('relation filters reject callbacks and non-record inputs before SQL', async () => {
		await withModels(async ({ Parent, trace }) => {
			const parent = await Parent.findOrFail(1);

			trace.calls = 0;
			const callback = () => ({ id: 42 });

			expect(() =>
				Parent.query().whereHas('children', (query) => query.where?.(callback as never)),
			).toThrow(TypeError);
			for (const invalid of [
				callback,
				null,
				undefined,
				42,
				'id',
				[],
				new Map(),
				new Date(),
				Object.create({ id: 42 }),
			]) {
				expect(() => parent.children().where(invalid)).toThrow(TypeError);
			}

			expect(trace.calls).toBe(0);
		});
	});
	test('relation filters reject non-array membership operands at composition', async () => {
		await withModels(async ({ Parent, trace }) => {
			const parent = await Parent.findOrFail(1);

			trace.calls = 0;
			for (const operator of ['in', 'notIn']) {
				for (const operand of [new Set([1]), null, '1', 1]) {
					expect(() =>
						parent.children().where({ id: op({ [operator]: operand } as never) }),
					).toThrow(`WHERE ${operator} operand for id must be an array`);
				}
			}

			expect(trace.calls).toBe(0);
		});
	});
	test('non-scalar filter operands fail with a clear error before SQL on every path', async () => {
		await withModels(async ({ database, trace, Parent, Child }) => {
			const parent = await Parent.findOrFail(1);

			const childQuery = database.table(children);

			const scalar = 'must be a string, number, bigint, boolean, Date or null.';

			const comparable = 'must be a string, number, bigint or Date.';

			// One case per rejected input class; each reached SQL before (R2-06).
			const cases: Array<[unknown, string]> = [
				[op({ eq: {} } as never), `WHERE eq operand for id ${scalar}`],
				[op({ eq: new Map() } as never), `WHERE eq operand for id ${scalar}`],
				[op({ ne: [1] } as never), `WHERE ne operand for id ${scalar}`],
				[op({ eq: () => 1 } as never), `WHERE eq operand for id ${scalar}`],
				[op({ eq: Symbol('id') } as never), `WHERE eq operand for id ${scalar}`],
				[op({ in: [{}] } as never), `WHERE in values for id ${scalar}`],
				[op({ notIn: [[1]] } as never), `WHERE notIn values for id ${scalar}`],
				[op({ gt: {} } as never), `WHERE gt operand for id ${comparable}`],
				[op({ gte: true } as never), `WHERE gte operand for id ${comparable}`],
				[op({ lt: null } as never), `WHERE lt operand for id ${comparable}`],
				[op({ lte: [1] } as never), `WHERE lte operand for id ${comparable}`],
				[op({ ilike: 1 } as never), 'WHERE ilike operand for id must be a string.'],
				[[{}], `WHERE value for id ${scalar}`],
				[() => 1, `WHERE value for id ${scalar}`],
				[Symbol('id'), `WHERE value for id ${scalar}`],
			];

			const paths: Array<[string, (where: never) => unknown]> = [
				['table read', (where) => childQuery.clone().withOptions({ where }).get()],
				['table count', (where) => childQuery.clone().withOptions({ where }).count()],
				['table predicate', (where) => childQuery.clone().where(where).get()],
				[
					'table update',
					(where) => childQuery.clone().withOptions({ where }).update({ active: 1 }),
				],
				['table delete', (where) => childQuery.clone().withOptions({ where }).delete()],
				['model query', (where) => Child.query().where(where).get()],
				['relation', (where) => parent.children().where(where).get()],
				[
					'relation existence',
					(where) =>
						Parent.query()
							.whereHas('children', (query) => query.where?.(where))
							.get(),
				],
			];

			trace.calls = 0;
			for (const [path, run] of paths) {
				for (const [operand, message] of cases) {
					let thrown: unknown;

					try {
						await run({ id: operand } as never);
					} catch (error) {
						thrown = error;
					}

					expect({ path, thrown: String(thrown) }).toEqual({
						path,
						thrown: `QueryInputError: ${message}`,
					});
				}
			}

			expect(trace.calls).toBe(0);
			expect(
				(
					await database.execute<{ active: number }>({
						text: 'SELECT active FROM scope_children ORDER BY id',
						params: [],
					})
				).map((row) => row.active),
			).toEqual([1, 0, 1, 0, 1, 1]);
		});
	});
	test('relation filters capture nested membership arrays at composition', async () => {
		await withModels(async ({ Parent }) => {
			const parent = await Parent.findOrFail(1);

			const ids = [1];

			const relation = parent.children().where({ id: op({ in: ids }) });

			ids[0] = 42;
			expect((await relation.get()).map((row) => row.id)).toEqual([1]);
			const empty: number[] = [];

			const none = parent
				.children()
				.where(Object.assign(Object.create(null), { id: op({ in: empty }) }));

			empty.push(1);
			expect(await none.count()).toBe(0);
		});
	});
	test('plans that cannot be snapshotted reject inside the active binding', async () => {
		await withModels(async ({ trace, Parent, Image }) => {
			const parent = await Parent.findOrFail(1);

			const image = await Image.findOrFail(7);

			let reads = 0;

			const getter = () => {
				reads++;

				return 1;
			};

			const operand = Object.defineProperty({}, 'gte', { enumerable: true, get: getter });

			const where = { id: operand } as never;

			trace.calls = 0;

			for (const relation of [
				parent.children(),
				parent.firstChild(),
				parent.child(),
				parent.tags(),
				parent.far(),
				parent.images(),
				parent.image(),
				image.imageable(),
			]) {
				expect(() => relation.where(where)).toThrow('Query plans cannot contain accessors.');
				// Other plan inputs still undergo the terminal's asynchronous snapshot check.
				Object.defineProperty(relation.relation, 'name', { enumerable: true, get: getter });
				await expect(relation.get()).rejects.toThrow('Query plans cannot contain accessors.');
			}

			expect(trace.calls).toBe(0);
			expect(reads).toBe(0);
		});
	});
	test('awaiting a relation reads it directly', async () => {
		await withModels(async ({ Parent, Image }) => {
			const parent = await Parent.findOrFail(1);

			expect((await parent.children()).map((r) => r.id)).toEqual([1]);
			expect((await parent.tags()).map((r) => r.id)).toEqual([1]);
			expect((await parent.far()).map((r) => r.id)).toEqual([1]);
			expect((await parent.images()).map((r) => r.id)).toEqual([1]);
			expect((await parent.image())?.id).toBe(1);
			expect((await (await Image.findOrFail(7)).imageable())?.id).toBe(1);
		});
	});
	test('singular morphs and through relations expose every terminal', async () => {
		await withModels(async ({ Parent, Image }) => {
			const parent = await Parent.findOrFail(1);

			expect((await parent.image().first())?.id).toBe(1);
			expect(await parent.image().count()).toBe(1);
			expect(await parent.image().pluck('active', 'id')).toEqual(new Map([[1, 1]]));
			expect(await parent.firstChild().pluck('active', 'id')).toEqual(new Map([[1, 1]]));
			expect((await parent.far().orderBy({ id: 'desc' }).first())?.id).toBe(1);
			expect(await (await Parent.findOrFail(3)).far().first()).toBeNull();

			const image = await Image.findOrFail(7);

			expect((await image.imageable().where({ active: 1 }).get())?.id).toBe(1);
			expect(await image.imageable().where({ active: 0 }).get()).toBeNull();
		});
	});
	test('pivot values are written with attached rows', async () => {
		await withModels(async ({ database, Parent }) => {
			await database.execute({ text: 'ALTER TABLE scope_pivot ADD COLUMN note TEXT', params: [] });

			const parent = await Parent.findOrFail(2);

			await parent.tags().withPivotValues({ note: 'primary' }).attach([1]);

			const rows = await database.execute({
				text: 'SELECT parent_id, tag_id, note FROM scope_pivot WHERE parent_id = 2 ORDER BY tag_id',
				params: [],
			});

			expect(rows).toEqual([
				{ parent_id: 2, tag_id: 1, note: 'primary' },
				{ parent_id: 2, tag_id: 4, note: null },
			]);
		});
	});
	test('saving through hasMany and hasOne sets the foreign key', async () => {
		await withModels(async ({ Parent, Child }) => {
			const parent = await Parent.findOrFail(4);

			const moved = await Child.findOrFail(9);

			expect((await parent.children().save(moved)).get('parent_id')).toBe(4);
			expect((await Child.findOrFail(9)).get('parent_id')).toBe(4);

			const created = await parent.children().save({ id: 20, active: 1, deleted_at: null });

			expect(created.get('parent_id')).toBe(4);

			const single = await parent.firstChild().save({ id: 21, active: 1, deleted_at: null });

			expect(single.get('parent_id')).toBe(4);
		});
	});
	test('saving a model from another session is rejected', async () => {
		await withModels(async ({ Child }) => {
			const foreign = await Child.findOrFail(1);

			await withModels(async ({ Parent, Child: InnerChild }) => {
				const parent = await Parent.findOrFail(4);

				await expect(parent.children().save(foreign)).rejects.toThrow(
					'Related model requires the exact active session.',
				);
				expect((await InnerChild.findOrFail(1)).get('parent_id')).toBe(1);
			});
		});
	});
	test('related reads refuse bindings from an independent session', async () => {
		await withIsolatedBoundDatabase(
			'relation_bindings',
			{ definition: { default: 'main' }, extraConnections: ['secondary'] },
			async (database) => {
				const owner = getTableBinding(database.table(children));

				const other = getTableBinding(database.connection('secondary').table(children));

				expect(() => assertRelatedTable(owner, other)).toThrow(
					'Related tables must belong to the exact same live session.',
				);
			},
		);
	});
});

test('rolled-back associations restore existing or absent foreign keys and loaded relations', async () => {
	await withModels(async ({ database, Parent, trace }) => {
		for (const projected of [false, true]) {
			let parent!: ParentEntity;

			let children: unknown;

			await database.transaction(async (transaction) => {
				const BoundParent = transaction.model(ParentDefinition);

				parent = projected
					? BoundParent.newFromTrustedRecord({ id: 1 })
					: await BoundParent.findOrFail(1);
				await parent.load('children');
				children = parent.loaded('children');
				expect(children).toHaveLength(1);
				await parent.child().associate({ id: 3 });
				expect(parent.get('child_id')).toBe(3);
				expect(parent.loaded('children')).toBeUndefined();
				transaction.requestRollback();
			});

			if (projected) {
				expect(parent.get('child_id')).toBeUndefined();
			} else {
				expect(parent.get('child_id')).toBe(1);
			}

			expect(Object.hasOwn(parent.toObject(), 'child_id')).toBe(!projected);
			expect(parent.loaded<unknown>('children')).toBe(children);
			expect((await Parent.findOrFail(1)).get('child_id')).toBe(1);
			const beforeSave = trace.sqlLog.filter((sql) => sql.startsWith('UPDATE')).length;

			await Parent.bind(parent).save();
			expect(trace.sqlLog.filter((sql) => sql.startsWith('UPDATE'))).toHaveLength(beforeSave);
		}
	});
});

test('association rollback preserves a later unsaved foreign-key edit for a rebound retry', async () => {
	await withModels(async ({ database, Parent }) => {
		let parent!: ParentEntity;

		let children: unknown;

		await database.transaction(async (transaction) => {
			parent = await transaction.model(ParentDefinition).findOrFail(1);
			await parent.load('children');
			children = parent.loaded('children');
			await parent.child().associate({ id: 3 });
			parent.set('child_id', 4);
			transaction.requestRollback();
		});

		expect(parent.get('child_id')).toBe(4);
		expect(parent.loaded<unknown>('children')).toBe(children);
		expect((await Parent.findOrFail(1)).get('child_id')).toBe(1);
		await Parent.bind(parent).save();
		expect((await Parent.findOrFail(1)).get('child_id')).toBe(4);
	});
});

test('conditional filters, descending order, firstOr and sole observe scopes and bounded reads', async () => {
	await withModels(async ({ Child, trace }) => {
		const q = Child.query()
			.when(
				false,
				() => {
					throw new Error('unexpected apply');
				},
				(query) => query.where({ active: 1 }),
			)
			.when(1, (query, n) => query.where({ parent_id: n }));

		expect((await q.sole()).id).toBe(1);
		expect(
			await q.firstOr(() => {
				throw new Error('unexpected fallback');
			}),
		).toBeInstanceOf(ChildEntity);
		expect(
			await Child.query()
				.where({ id: 5 })
				.firstOr(() => 42),
		).toBe(42);
		await expect(Child.query().where({ id: 5 }).sole()).rejects.toThrow('not found');
		await expect(Child.query().sole()).rejects.toThrow('multiple');
		expect(trace.sqlLog.at(-1)).toMatch(/LIMIT 2/);
		expect((await Child.query().orderByDesc('id').limit(1).sole()).id).toBe(9);
	});
});
test('withWhereHas filters matching owners and eagerly loads the same scoped subset', async () => {
	await withModels(async ({ Parent, Child, trace }) => {
		let calls = 0;

		const q = Parent.query().withWhereHas('children', (query) => {
			calls++;
			query.where({ id: 1 });
		});

		const before = trace.calls;

		const [owner] = await q.get();

		expect(trace.calls - before).toBe(2);
		expect(calls).toBe(1);
		expect(owner?.loaded<{ id: number }[]>('children')?.map((item) => item.id)).toEqual([1]);
		expect(await Parent.query().whereRelation('children', { id: 2 }).count()).toBe(0);
		expect(await Parent.query().whereRelation('children', { id: 3 }).count()).toBe(1);
		const child = await Child.findOrFail(1);

		expect((await Parent.query().whereBelongsTo(child, 'child').sole()).id).toBe(1);
		expect(() => Parent.query().whereBelongsTo(child, 'children')).toThrow('belongsTo');
		expect(() => Parent.query().whereBelongsTo(Child.newRecord({ id: 1 }), 'child')).toThrow(
			'persisted',
		);
	});
});
test('ordered one-of-many eager loads use a stable primary key tie-breaker', async () => {
	await withModels(async ({ database, Parent }) => {
		await database.execute({
			text: 'INSERT INTO scope_children VALUES (10,1,1,NULL),(11,1,1,NULL),(12,1,0,NULL)',
			params: [],
		});
		const first = await Parent.query().with('newest', 'oldest').findOrFail(1);

		expect(first.loaded<{ id: number }>('newest')?.id).toBe(11);
		expect(first.loaded<{ id: number }>('oldest')?.id).toBe(1);
		expect((await first.firstChild().latestOfMany().get())?.id).toBe(11);
		expect((await first.firstChild().oldestOfMany('active').get())?.id).toBe(1);
	});
});
test('syncWithoutDetaching adds missing IDs without deleting or duplicating existing memberships', async () => {
	await withModels(async ({ database, Parent }) => {
		const parent = await Parent.findOrFail(1);

		await parent.tags().syncWithoutDetaching([1, 4, 4]);
		await parent.tags().syncWithoutDetaching(['4']);
		const rows = await database.execute<{ tag_id: number }>({
			text: 'SELECT tag_id FROM scope_pivot WHERE parent_id=1 ORDER BY tag_id',
			params: [],
		});

		expect(rows.map((row) => row.tag_id)).toEqual([1, 2, 3, 4]);
	});
});

test('correlated aggregates retain scoped joins, exact decimals and aliases in one statement', async () => {
	await withModels(async ({ database, Parent, Image, trace }) => {
		await database.execute({ text: 'INSERT INTO scope_children VALUES (10,1,1,NULL)', params: [] });
		const before = trace.calls;

		const rows = await Parent.query()
			.withCount('children')
			.withSum('children', 'id')
			.withAvg('children', 'id', 'mean')
			.withExists('children')
			.withExists('tags', 'has_tags')
			.withSum('tags', 'id', 'pivot_sum')
			.withSum('far', 'id', 'through_sum')
			.withSum('images', 'id', 'morph_sum')
			.where({ id: 1 })
			.get();

		expect(trace.calls - before).toBe(1);
		expect(rows[0]?.get('children_count')).toBe(2);
		expect(rows[0]?.data.children_sum_id).toBe(11);
		expect(rows[0]?.get('mean')).toMatch(/^5\.50*$/);
		expect(rows[0]?.get('children_exists')).toBe(true);
		expect(rows[0]?.get('has_tags')).toBe(true);
		expect(rows[0]?.get('pivot_sum')).toBe(1);
		expect(rows[0]?.get('through_sum')).toBe(1);
		expect(rows[0]?.get('morph_sum')).toBe(1);
		const empty = await Parent.query()
			.withAvg('children', 'id')
			.withSum('children', 'id')
			.withExists('children')
			.findOrFail(4);

		expect(empty.get('children_avg_id')).toBeNull();
		expect(empty.get('children_sum_id')).toBeNull();
		expect(empty.get('children_exists')).toBe(false);
		expect(
			(await Image.query().withExists('imageable').findOrFail(1)).get('imageable_exists'),
		).toBe(true);
		expect(() => Image.query().withAvg('imageable', 'id')).toThrow('target column');
		expect(() => Parent.query().withSum('children', 'x' as never)).toThrow('target column');
		expect(() => Parent.query().withSum('children', 'id', 'id')).toThrow('table columns');
		expect(() =>
			Parent.query().withAvg('children', 'id', 'value').withExists('tags', 'value'),
		).toThrow('alias');
		expect(() => Parent.query().withExists('tags', '__proto__')).toThrow('alias');
		expect(() => Parent.query().withExists('tags', 'tags').with('tags')).toThrow('alias');
		expect(() => Parent.query().with('tags').withExists('tags', 'tags')).toThrow('alias');
	});
});

test('query metrics time root, transaction and failed statements while isolating siblings', async () => {
	await withModels(async ({ database, Parent }) => {
		const [observed, empty] = await Promise.all([
			DB.withQueryMetrics(async (snapshot) => {
				await Parent.findOrFail(1);
				await database.transaction((tx) => tx.model(ParentDefinition).findOrFail(2));
				await expect(database.execute({ text: 'SELECT 1 / 0', params: [] })).rejects.toThrow();

				return snapshot();
			}),
			DB.withQueryMetrics(async (snapshot) => {
				await Promise.resolve();

				return snapshot();
			}),
		]);

		expect(empty).toEqual({ count: 0, durationMs: 0 });
		expect(observed.count).toBe(3);
		expect(observed.durationMs).toBeGreaterThan(0);
		expect(Object.keys(observed).sort()).toEqual(['count', 'durationMs']);
	});
});
test('query budgets are async-local across sibling tasks and aggregate nested transactions and execution', async () => {
	await withModels(async ({ database, Parent }) => {
		const [a, b] = await Promise.all([
			DB.expectsDatabaseQueryCount(1, () => Parent.findOrFail(1)),
			DB.expectsDatabaseQueryCount(3, async () => {
				await DB.expectsDatabaseQueryCount(1, () => Parent.findOrFail(2));
				await database.transaction(async (tx) => {
					await tx.model(ParentDefinition).findOrFail(1);
					await tx.transaction(async (child) => {
						await child.model(ParentDefinition).findOrFail(2);
					});
				});

				return 42;
			}),
		]);

		expect(a.id).toBe(1);
		expect(b).toBe(42);
		await expect(DB.expectsDatabaseQueryCount(0, () => Parent.findOrFail(1))).rejects.toThrow(
			'received 1',
		);
		await expect(DB.expectsDatabaseQueryCount(-1, () => Parent.findOrFail(1))).rejects.toThrow(
			'count',
		);
		await expect(DB.expectsDatabaseQueryCount(0, () => Parent.findOrFail(0))).rejects.toThrow(
			'not found',
		);
	});
});
test('N+1 detection sees repeated parameterized queries but accepts set loads; lazy guard scopes implicit awaits only', async () => {
	await withModels(async ({ Parent }) => {
		const owners = await Parent.query().get();

		await expect(
			DB.detectNPlusOne(async () => {
				for (const owner of owners) {
					await owner.children().get();
				}
			}),
		).rejects.toThrow('N+1');
		const batch = await DB.detectNPlusOne(() => Parent.query().with('children').get());

		expect(batch.length).toBe(4);
		await expect(DB.detectNPlusOne(() => Parent.query().get(), 1)).rejects.toThrow('threshold');
		const first = await Parent.findOrFail(1);

		await expect(DB.preventLazyLoading(async () => await first.children())).rejects.toThrow(
			'Implicit',
		);
		expect((await DB.preventLazyLoading(() => first.children().get())).length).toBe(1);
		expect((await first.children()).length).toBe(1);
	});
});

test('loadMissing preserves constrained results, empty relations and existing parents during nested traversal', async () => {
	await withModels(async ({ Parent }) => {
		const parent = await Parent.findOrFail(1);

		await DB.expectsDatabaseQueryCount(2, () =>
			parent.loadMissing('children', 'rejected', 'children'),
		);
		const children = parent.loaded('children');

		expect(children?.map((row) => row.id)).toContain(1);
		expect(parent.loaded('rejected')).toEqual([]);
		await DB.expectsDatabaseQueryCount(0, () => parent.loadMissing(['children', 'rejected']));
		expect(parent.loaded('children')).toBe(children);
		const empty = await Parent.findOrFail(3);

		await empty.loadMissing('firstChild');
		await DB.expectsDatabaseQueryCount(0, () => empty.loadMissing('firstChild'));
		await parent.loadMissing('images.imageable');
		await DB.expectsDatabaseQueryCount(0, () => parent.loadMissing('images.imageable'));
	});
});

test('same-root eager paths resolve once and preserve constrained subsets in both call orders', async () => {
	await withModels(async ({ database, Parent, trace }) => {
		await database.execute({ text: 'INSERT INTO scope_children VALUES (10,1,1,NULL)', params: [] });
		await database.execute({
			text: "INSERT INTO scope_images VALUES (11,'parents',1,1,NULL)",
			params: [],
		});
		for (const nestedFirst of [true, false]) {
			const owner = Parent.query();

			if (nestedFirst) {
				owner.with('children');
			}

			owner.withWhereHas('children', (q) => q.where({ id: 1 }));

			if (!nestedFirst) {
				owner.with('children');
			}

			const before = trace.calls;

			const [result] = await owner.get();

			expect(trace.calls - before).toBe(2);
			expect(result?.loaded('children')?.map((child) => child.id)).toEqual([1]);
			const imagesQuery = Parent.query();

			if (nestedFirst) {
				imagesQuery.with('images.imageable');
			}

			imagesQuery.withWhereHas('images', (q) => q.where({ id: 1 }));

			if (!nestedFirst) {
				imagesQuery.with('images.imageable');
			}

			const nestedBefore = trace.calls;

			const [nested] = await imagesQuery.get();

			expect(trace.calls - nestedBefore).toBe(3);
			const images = nested?.loaded<ImageEntity[]>('images');

			expect(images?.map((image) => image.id)).toEqual([1]);
			expect(images?.[0]?.loaded('imageable')).toEqual({ id: 1, child_id: 1 });
			expect(() => imagesQuery.withWhereHas('images')).toThrow('already constrained');
		}
	});
});
test('async constraints fail before any query is sent', async () => {
	await withModels(async ({ Parent, trace }) => {
		const before = trace.calls;

		expect(() =>
			// @ts-expect-error Async filters cannot safely modify a synchronous builder.
			Parent.query().when(true, async (query) => {
				await Promise.resolve();
				query.where({ id: 1 });
			}),
		).toThrow('synchronous');
		expect(() =>
			Parent.query().when(
				false,
				() => {},
				// @ts-expect-error Fallback filters have the same synchronous contract.
				async () => {
					throw new Error('ignored rejection');
				},
			),
		).toThrow('synchronous');
		expect(() =>
			// @ts-expect-error A deferred relation predicate could broaden a query.
			Parent.query().withWhereHas('children', async (q) => {
				await Promise.resolve();
				q.where({ id: 1 });
			}),
		).toThrow('synchronous');
		expect(trace.calls).toBe(before);
	});
});

test('self-relation predicates and aggregates correlate the outer identifier and retain scoped inner filters', async () => {
	await withModels(async ({ database, Parent, Child }) => {
		expect(() => Parent.query().whereHas('shadowPivot')).toThrow('shadow');
		const results = await Parent.query().withExists('selfChildren').orderBy({ id: 'asc' }).get();

		expect(results.map((row) => row.data.selfChildren_exists)).toEqual([true, true, true, false]);
		await database.execute({
			text: "INSERT INTO scope_children VALUES (10,1,1,NULL),(11,1,1,'gone')",
			params: [],
		});
		const rows = await Child.query()
			.withSum('peers', 'id')
			.withCount('peers')
			.withAvg('peers', 'id')
			.withExists('peers')
			.orderBy({ id: 'asc' })
			.get();

		expect(rows.map((row) => [row.id, row.data.peers_count, row.data.peers_exists])).toEqual([
			[1, 2, true],
			[3, 0, false],
			[9, 0, false],
			[10, 0, false],
		]);
		expect(Number(rows[0]?.data.peers_sum_id)).toBe(11);
		expect(Number(rows[0]?.data.peers_avg_id)).toBe(5.5);
		expect(rows[1]?.data.peers_avg_id).toBeNull();
		const owners = await Child.query()
			.withWhereHas('peers', (q) => q.where({ id: 10 }))
			.where({ active: 1 })
			.get();

		expect(owners.map((row) => row.id)).toEqual([1]);
		expect(owners[0]?.loaded('peers')?.map((item) => item.id)).toEqual([10]);
		expect(
			(await Child.query().whereRelation('owner', { id: 1 }).orderBy({ id: 'asc' }).get()).map(
				(row) => row.id,
			),
		).toEqual([1, 10]);
	});
});
