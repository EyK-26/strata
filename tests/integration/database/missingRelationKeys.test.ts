import { expect, test } from 'bun:test';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import {
	defineModel,
	defineRepository,
	type ModelDefinition,
} from '@getstrata/core/database/definitions';
import { RecordNotFoundError } from '@getstrata/core/database/errors';
import { Model, op } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';

import { withBoundDatabase } from '../../helpers/boundRepositoryHarness';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

type Parent = { id: number; name: string };

type Child = {
	id: number;
	parent_id: number | null;
	bridge_id: number;
	name: string;
	imageable_type: string | null;
	imageable_id: number | null;
};

type Bridge = { id: number; parent_id: number };

class ParentEntity extends Model<Parent, 'id'> {
	children() {
		return this.hasMany(childDefinition, 'parent_id');
	}
	child() {
		return this.hasOne(childDefinition, 'parent_id');
	}
	images() {
		return this.morphMany(childDefinition, 'imageable');
	}
	image() {
		return this.morphOne(childDefinition, 'imageable');
	}
	through() {
		return this.hasManyThrough(childDefinition, bridgeDefinition, 'parent_id', 'bridge_id');
	}
}

class ChildEntity extends Model<Child, 'id'> {
	parent() {
		return this.belongsTo(parentDefinition, 'parent_id');
	}
	imageable() {
		return this.morphTo({ parents: parentDefinition }, 'imageable');
	}
}

const parentRepository = defineRepository({
	name: 'MissingKeyParents',
	table: defineTable<Parent, 'id'>({
		name: 'parents',
		primaryKey: 'id',
		columns: ['id', 'name'],
	}),
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const childRepository = defineRepository({
	name: 'MissingKeyChildren',
	table: defineTable<Child, 'id'>({
		name: 'children',
		primaryKey: 'id',
		columns: ['id', 'parent_id', 'bridge_id', 'name', 'imageable_type', 'imageable_id'],
	}),
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const bridgeRepository = defineRepository({
	name: 'MissingKeyBridges',
	table: defineTable<Bridge, 'id'>({
		name: 'bridges',
		primaryKey: 'id',
		columns: ['id', 'parent_id'],
	}),
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const parentDefinition: ModelDefinition<Parent, 'id', ParentEntity> = defineModel({
	name: 'MissingKeyParent',
	repository: parentRepository,
	dependencies: [],
	attributes: { fillable: ['name'], timestamps: false },
	construct: (state, binding) => new ParentEntity(state, binding),
});

const childDefinition: ModelDefinition<Child, 'id', ChildEntity> = defineModel({
	name: 'MissingKeyChild',
	repository: childRepository,
	dependencies: [],
	attributes: { fillable: ['name', 'parent_id'], timestamps: false },
	construct: (state, binding) => new ChildEntity(state, binding),
});

const bridgeDefinition: ModelDefinition<Bridge, 'id', Model<Bridge, 'id'>> = defineModel({
	name: 'MissingKeyBridge',
	repository: bridgeRepository,
	dependencies: [],
	attributes: { fillable: ['parent_id'], timestamps: false },
	construct: (state, binding) => new Model(state, binding),
});

for (const missing of [undefined, null]) {
	test(`relations with a ${missing} parent key return empty reads and refuse writes`, async () => {
		const statements: string[] = [];

		await withBoundDatabase(
			{
				definition: {
					default: 'main',
					connections: { main: UNOPENED_POSTGRES },
					repositories: [parentRepository, childRepository, bridgeRepository],
					models: [parentDefinition, childDefinition, bridgeDefinition],
				},
				connection: {
					async unsafe<T>(text: string): Promise<T[]> {
						statements.push(text);

						return [];
					},
				},
			},
			async (database) => {
				const Parents = database.model(parentDefinition);

				const Children = database.model(childDefinition);

				const parent =
					missing === undefined
						? Parents.newRecord({ name: 'Unsaved' })
						: Parents.newFromTrustedRecord({ id: missing, name: 'No key' });

				const child = Children.newRecord({ name: 'Unrelated' });

				for (const relation of [
					parent.children(),
					parent.images(),
					parent.through(),
					parent.child(),
					parent.image(),
					child.parent(),
					child.imageable(),
				]) {
					expect(() => relation.where({ id: op({} as never) })).toThrow(TypeError);
					expect(() => relation.where({ id: op({ eq: undefined } as never) })).toThrow(TypeError);
				}

				for (const relation of [parent.children(), parent.images(), parent.through()]) {
					expect(await relation.get()).toEqual([]);
					expect(await relation.first()).toBeNull();
					expect(await relation.count()).toBe(0);
					expect(await relation.pluck('name')).toEqual([]);
					expect(await relation.pluck('name', 'id')).toEqual(new Map());
					expect(await relation.value('name')).toBeNull();
				}

				for (const relation of [parent.child(), parent.image()]) {
					expect(await relation.get()).toBeNull();
					expect(await relation.first()).toBeNull();
					expect(await relation.count()).toBe(0);
					expect(await relation.pluck('name')).toEqual([]);
					expect(await relation.pluck('name', 'id')).toEqual(new Map());
					expect(await relation.value('name')).toBeNull();
				}

				await expect(parent.children().create({ name: 'No write' })).rejects.toThrow(TypeError);
				await expect(parent.children().createMany([{ name: 'No write' }])).rejects.toThrow(
					TypeError,
				);
				await expect(parent.children().save(child)).rejects.toThrow(TypeError);
				await expect(parent.child().create({ name: 'No write' })).rejects.toThrow(TypeError);
				await expect(parent.child().save(child)).rejects.toThrow(TypeError);
				await expect(parent.images().create({ name: 'No write' })).rejects.toThrow(TypeError);
				await expect(parent.image().create({ name: 'No write' })).rejects.toThrow(TypeError);
				await expect(child.parent().associate({ id: 1 })).rejects.toThrow(TypeError);
				await expect(child.parent().dissociate()).rejects.toThrow(TypeError);

				const orphan = Children.newFromTrustedRecord({
					id: 5,
					parent_id: missing,
					imageable_type: 'parents',
					imageable_id: missing,
				});

				for (const relation of [orphan.parent(), orphan.imageable()]) {
					expect(await relation.get()).toBeNull();
					expect(await relation.pluck('name')).toEqual([]);
					expect(await relation.pluck('name', 'id')).toEqual(new Map());
					expect(await relation.value('name')).toBeNull();
				}

				await expect(orphan.parent().associate(parent)).rejects.toThrow(TypeError);
				expect(statements).toEqual([]);

				const saved = Parents.hydrate({ id: 0, name: 'Zero is a key' });

				expect(await saved.children().get()).toEqual([]);
				expect(statements).toHaveLength(1);
			},
		);
	});
}

test('association writes accept the returned key, preserve edits and invalidate stale relations', async () => {
	const original: Child = {
		id: 5,
		parent_id: 1,
		bridge_id: 9,
		name: 'Persisted',
		imageable_type: null,
		imageable_id: null,
	};

	const responses: Child[][] = [
		[{ ...original, parent_id: 2 }],
		[],
		[{ ...original, parent_id: null }],
		[],
	];

	const statements: string[] = [];

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				repositories: [parentRepository, childRepository, bridgeRepository],
				models: [parentDefinition, childDefinition, bridgeDefinition],
			},
			connection: {
				async unsafe<T>(text: string): Promise<T[]> {
					statements.push(text);

					return (responses.shift() ?? []) as T[];
				},
			},
		},
		async (database) => {
			const child = database.model(childDefinition).hydrate(original);

			child.set('name', 'Unsaved edit');
			child.setLoaded('parent', { id: 1 });
			await child.parent().associate({ id: 2 });
			expect(child.get('parent_id')).toBe(2);
			expect(child.get('name')).toBe('Unsaved edit');
			expect(child.loaded('parent')).toBeUndefined();

			const cached = { id: 2 };

			child.setLoaded('parent', cached);
			await expect(child.parent().associate({ id: 3 })).rejects.toThrow(RecordNotFoundError);
			expect(child.get('parent_id')).toBe(2);
			expect(child.loaded<typeof cached>('parent')).toBe(cached);

			await child.parent().dissociate();
			expect(child.get('parent_id')).toBeNull();
			expect(child.get('name')).toBe('Unsaved edit');
			expect(child.loaded('parent')).toBeUndefined();
			child.setLoaded('parent', cached);
			await expect(child.parent().dissociate()).rejects.toThrow(RecordNotFoundError);
			expect(child.get('parent_id')).toBeNull();
			expect(child.loaded<typeof cached>('parent')).toBe(cached);
			const calls = statements.length;

			expect(await child.parent().get()).toBeNull();
			expect(statements).toHaveLength(calls);
		},
	);
});

test('through existence and absence work when the bridge has no soft-delete column', async () => {
	await withIsolatedBoundDatabase(
		'plain_through_exists',
		{
			definition: {
				default: 'main',
				repositories: [parentRepository, childRepository, bridgeRepository],
				models: [parentDefinition, childDefinition, bridgeDefinition],
			},
		},
		async (database) => {
			for (const text of [
				'CREATE TABLE parents (id INTEGER PRIMARY KEY, name TEXT)',
				'CREATE TABLE bridges (id INTEGER PRIMARY KEY, parent_id INTEGER)',
				'CREATE TABLE children (id INTEGER PRIMARY KEY, bridge_id INTEGER)',
				"INSERT INTO parents VALUES(1,'Linked'),(2,'Empty')",
				'INSERT INTO bridges VALUES(10,1),(20,2)',
				'INSERT INTO children VALUES(100,10)',
			]) {
				await database.execute({ text, params: [] });
			}

			const Parents = database.model(parentDefinition);

			expect((await Parents.query().whereHas('through').get()).map((row) => row.id)).toEqual([1]);
			expect((await Parents.query().doesntHave('through').get()).map((row) => row.id)).toEqual([2]);
			const rows = await Parents.query().orderBy({ id: 'asc' }).withCount('through', 'total').get();

			expect(rows.map((row) => row.toObject().total)).toEqual([1, 0]);
		},
	);
});
