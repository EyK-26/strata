import { describe, expect, test } from 'bun:test';

import { service, valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import { type ModelObserver, modelObserverEffects } from '#core/database/definitions';
import { defineModel, field, modelTable } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import {
	createIsolatedPostgres,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
	UNOPENED_POSTGRES,
} from '../../helpers/isolatedPostgres';

class Entity extends defineModel({
	table: 'registration_rows',
	fields: { id: field.number(), label: field.string() },
}) {
	static $fillable = ['id', 'label'];
	static $timestamps = false;
}

const config = {
	default: 'main',
	connections: { main: UNOPENED_POSTGRES },
};

/** Settings and a provider for an application on its own database, dropped when it stops. */
async function isolated() {
	const database = await createIsolatedPostgres('b1_registration');

	return {
		database,
		providers: [isolatedPostgresProvider(database)],
		settings: { ...config, connections: { main: isolatedConnection(database) } },
	};
}

async function schema(db: DatabaseSession) {
	await db.execute({
		text: 'CREATE TABLE registration_rows (id SERIAL PRIMARY KEY, label TEXT)',
		params: [],
	});
}

describe('model registration and observer contracts', () => {
	test('a class or a model name registered twice rejects the whole declaration', () => {
		class Shared extends defineModel({
			table: 'registration_rows',
			fields: { id: field.number() },
			name: 'Entity',
		}) {}

		expect(() => createDatabaseBindings({ ...config, models: [Entity, Entity] })).toThrow(
			'Duplicate model class.',
		);
		expect(() => createDatabaseBindings({ ...config, models: [Entity, Shared] })).toThrow(
			'Duplicate model name "Entity".',
		);
	});
	test('failed preparation leaves no partially registered observers in a fresh application', async () => {
		let attempts = 0;

		const hooks: string[] = [];

		const Before = createServiceToken<ModelObserver<Entity>>('before-prepared');

		const Prepared = createServiceToken<ModelObserver<Entity>>('prepared-observer');

		const declarations = (
			settings: typeof config | Awaited<ReturnType<typeof isolated>>['settings'],
		) => [
			valueService(Before, { creating: () => hooks.push('before-prepared') }),
			service(Prepared, {
				lifetime: 'application',
				dependencies: [],
				create: () => {
					const attempt = ++attempts;

					if (attempt === 1) {
						throw new Error('registration preparation failed');
					}

					return { creating: () => hooks.push(`prepared-${attempt}`) };
				},
			}),
			...createDatabaseBindings({
				...settings,
				models: [Entity],
				modelEffects: [
					modelObserverEffects(Entity, Before),
					modelObserverEffects(Entity, Prepared),
				],
			}),
		];

		// Preparation fails before any query, so this application never needs a database.
		const failed = createApplication({ providers: [], services: declarations(config) });

		await expect(failed.start()).rejects.toThrow('registration preparation failed');
		await failed.stop();
		expect(hooks).toEqual([]);
		const running = await isolated();

		const app = createApplication({
			providers: running.providers,
			services: declarations(running.settings),
		});

		await startIsolatedPostgresApplication(app, [running.database]);
		try {
			await app.run(async (scope) => {
				const db = scope.resolve(DATABASE_SESSION_TOKEN);

				await schema(db);
				const model = db.model(Entity);

				await model.create({ id: 1, label: 'visible' });
				await model.create({ id: 2, label: 'hidden' });
				expect(hooks).toEqual(['before-prepared', 'prepared-2', 'before-prepared', 'prepared-2']);
				expect((await model.query().get()).map((row) => row.id)).toEqual([1, 2]);
				expect(attempts).toBe(2);
			});
		} finally {
			await app.stop();
		}
	});
	test('async observers run in order and cancellation stops later hooks before persistence', async () => {
		const hooks: string[] = [];

		const First = createServiceToken<ModelObserver<Entity>>('first');

		const Cancel = createServiceToken<ModelObserver<Entity>>('cancel');

		const Later = createServiceToken<ModelObserver<Entity>>('later');

		class Cancelled extends Entity {}

		const owned = await isolated();

		const app = createApplication({
			providers: owned.providers,
			services: [
				valueService(First, {
					saving: async () => {
						await Promise.resolve();
						hooks.push('first-saving');
					},
				}),
				valueService(Cancel, {
					saving: () => {
						hooks.push('cancel-saving');

						return false;
					},
				}),
				valueService(Later, {
					saving: () => hooks.push('later-saving'),
					creating: () => hooks.push('creating'),
					created: () => hooks.push('created'),
					saved: () => hooks.push('saved'),
				}),
				...createDatabaseBindings({
					...owned.settings,
					models: [Cancelled],
					modelEffects: [
						modelObserverEffects(Cancelled, First),
						modelObserverEffects(Cancelled, Cancel),
						modelObserverEffects(Cancelled, Later),
					],
				}),
			],
		});

		await startIsolatedPostgresApplication(app, [owned.database]);
		try {
			await app.run((scope) => schema(scope.resolve(DATABASE_SESSION_TOKEN)));
			await expect(
				app.run((scope) =>
					scope
						.resolve(DATABASE_SESSION_TOKEN)
						.model(Cancelled)
						.create({ id: 1, label: 'cancelled' }),
				),
			).rejects.toThrow('Cancelled.create() was cancelled by an observer.');
			expect(hooks).toEqual(['first-saving', 'cancel-saving']);
			await app.run(async (scope) =>
				expect(
					await scope
						.resolve(DATABASE_SESSION_TOKEN)
						.execute({ text: 'SELECT * FROM registration_rows', params: [] }),
				).toHaveLength(0),
			);
		} finally {
			await app.stop();
		}
	});
	test('observers belong to the class they are declared for, not to its siblings', async () => {
		const hooks: string[] = [];

		class Child extends Entity {}

		const ParentObserver = createServiceToken<ModelObserver<Entity>>('parent');

		const ChildObserver = createServiceToken<ModelObserver<Child>>('child');

		class Parent extends Entity {}

		await withIsolatedBoundDatabase(
			'b1_registration',
			{
				definition: {
					...config,
					models: [Parent, Child],
					modelEffects: [
						modelObserverEffects(Parent, ParentObserver),
						modelObserverEffects(Child, ChildObserver),
					],
				},
				services: [
					valueService(ParentObserver, { creating: () => hooks.push('parent') }),
					valueService(ChildObserver, { creating: () => hooks.push('child') }),
				],
			},
			async (db) => {
				await schema(db);
				await db.model(Child).create({ id: 1, label: 'child' });
				await db.model(Parent).create({ id: 2, label: 'parent' });
				expect(hooks).toEqual(['child', 'parent']);
				expect(db.model(Child)).not.toBe(db.model(Parent));
				expect(db.model(Child).definition.table).toBe(modelTable(Child));
				expect(db.model(Parent).definition.table).toBe(modelTable(Parent));
				expect(modelTable(Child)).toEqual(modelTable(Parent));
			},
		);
	});
});
