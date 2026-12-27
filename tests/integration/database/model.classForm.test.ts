import { expect, test } from 'bun:test';

import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import { MODEL_EVENTS, type ModelObserver, modelObserverEffects } from '#core/database/definitions';
import { defineModel, field, type Model } from '#core/database/model';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

class Comment extends defineModel({
	table: 'form_comments',
	fields: { id: field.number(), post_id: field.number(), body: field.string() },
}) {
	static $fillable = ['post_id', 'body'];
	static $timestamps = false;
}

class Post extends defineModel({
	table: 'form_posts',
	fields: {
		id: field.number(),
		title: field.string(),
		deleted_at: field.nullable(field.timestamp()),
	},
	softDeletes: true,
}) {
	static $fillable = ['title'];
	static $timestamps = false;

	comments() {
		return this.hasMany(Comment, 'post_id');
	}
}

const SCHEMA = [
	'CREATE TABLE form_posts (id SERIAL PRIMARY KEY, title TEXT NOT NULL, deleted_at TIMESTAMPTZ)',
	'CREATE TABLE form_comments (id SERIAL PRIMARY KEY, post_id INTEGER NOT NULL, body TEXT NOT NULL)',
];

test('a model class runs its observers in the order of the record’s life', async () => {
	const seen: string[] = [];

	const observer = createServiceToken<ModelObserver<Model<object, never>>>('form.observer');

	const hooks = Object.fromEntries(
		MODEL_EVENTS.map((event) => [event, () => void seen.push(event)]),
	) as ModelObserver<Model<object, never>>;

	await withIsolatedBoundDatabase(
		'class_form_events',
		{
			definition: {
				default: 'main',
				models: [Post, Comment],
				modelEffects: [modelObserverEffects(Post, observer)],
			},
			services: [valueService(observer, hooks)],
		},
		async (database) => {
			for (const text of SCHEMA) {
				await database.execute({ text, params: [] });
			}

			const posts = database.model(Post);

			const step = async (work: () => unknown) => {
				seen.length = 0;
				await work();

				return [...seen];
			};

			let post = posts.newRecord({ title: 'first' });

			expect(await step(() => post.save())).toEqual(['saving', 'creating', 'created', 'saved']);
			expect(
				await step(async () => {
					post = await posts.findOrFail(post.id);
				}),
			).toEqual(['retrieved']);
			expect(await step(() => post.update({ title: 'second' }))).toEqual([
				'saving',
				'updating',
				'updated',
				'saved',
			]);
			expect(await step(() => post.delete())).toEqual(['deleting', 'deleted']);
			expect(await step(() => post.restore())).toEqual(['restoring', 'restored']);
			expect(await step(() => post.forceDelete())).toEqual(['forceDeleting', 'forceDeleted']);
		},
	);
});

test('registration refuses a model class that names a column it does not declare', () => {
	class Fillable extends defineModel({ table: 'form_a', fields: { id: field.number() } }) {
		static $fillable = ['missing'];
	}

	class Guarded extends defineModel({ table: 'form_b', fields: { id: field.number() } }) {
		static $guarded = ['missing'];
	}

	class Cast extends defineModel({ table: 'form_c', fields: { id: field.number() } }) {
		static $casts = { missing: 'json' as const };
	}

	const register = (model: typeof Fillable | typeof Guarded | typeof Cast) => () =>
		createDatabaseBindings({
			default: 'main',
			connections: { main: UNOPENED_POSTGRES },
			models: [model],
		});

	expect(register(Fillable)).toThrow('Unknown model attribute column.');
	expect(register(Guarded)).toThrow('Unknown model attribute column.');
	expect(register(Cast)).toThrow('Unknown cast column.');
});

test('related records are of the named class and belong to the session of their parent', async () => {
	await withIsolatedBoundDatabase(
		'class_form_relations',
		{ definition: { default: 'main', models: [Post, Comment] } },
		async (database) => {
			for (const text of SCHEMA) {
				await database.execute({ text, params: [] });
			}

			const post = await database.model(Post).create({ title: 'parent' });

			// The relation is used outside the transaction first.
			expect(await post.comments().count()).toBe(0);

			await expect(
				database.transaction(async (transaction) => {
					const held = await transaction.model(Post).findOrFail(post.id);

					const written = await held.comments().create({ body: 'uncommitted' });

					expect(written).toBeInstanceOf(Comment);
					expect(await held.comments().count()).toBe(1);
					throw new Error('abort');
				}),
			).rejects.toThrow('abort');
			expect(await database.model(Comment).count()).toBe(0);
		},
	);
});

test('a record read in one workspace cannot be bound in another', async () => {
	await withIsolatedBoundDatabase(
		'class_form_workspace',
		{ definition: { default: 'main', models: [Post, Comment] } },
		async (database, invoke) => {
			for (const text of SCHEMA) {
				await database.execute({ text, params: [] });
			}

			await database.model(Post).create({ title: 'held' });

			const held = await invoke((scoped) => scoped.model(Post).findOrFail(1), {
				kind: 'command',
				tenant: { id: 1 },
			});

			await invoke(
				(scoped) => {
					expect(() => scoped.model(Post).bind(held)).toThrow('authority mismatch');
				},
				{ kind: 'command', tenant: { id: 2 } },
			);
		},
	);
});
