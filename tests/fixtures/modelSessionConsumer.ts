/** Installed consumer of named connections, model mutations and transaction lifetimes. */
import assert from 'node:assert/strict';

import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { type AfterCommitModelListener, modelEffects } from '@getstrata/core/database/definitions';
import { defineModel, field, modelTable } from '@getstrata/core/database/model';
import type {
	DatabaseConnectionOptions,
	DatabaseSession,
	TransactionSession,
} from '@getstrata/core/database/session';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

import { createModelWriteHookFixture } from './modelWriteHookConsumer.ts';

type Item = { id: number; scope: string; label: string };
const url = process.env.DATABASE_URL;
assert.ok(url, 'The generated fixture must provide its restricted runtime URL.');
const connection: DatabaseConnectionOptions = { url, max: 2 };
const events: unknown[] = [];
const listener = createServiceToken<AfterCommitModelListener<Item>>('items.created');

class ScopedItem extends defineModel({
	table: 'rebinding_items',
	fields: { id: field.number(), scope: field.string(), label: field.string() },
}) {
	static $fillable = ['scope', 'label'] as const;
	static $timestamps = false;
	readonly #label = 'application-owned model';
	modelLabel() {
		return this.#label;
	}
}

function findScoped(session: DatabaseSession | TransactionSession) {
	return session
		.table(modelTable(ScopedItem))
		.where({ scope: 'north' })
		.orderBy({ id: 'ASC' })
		.get();
}

const hooks = createModelWriteHookFixture();
const app = createApplication({
	providers: [],
	services: [
		valueService(listener, (row) => {
			events.push(row);
		}),
		...createDatabaseBindings({
			default: 'primary',
			connections: { primary: connection, secondary: connection },
			models: [ScopedItem, ...hooks.models],
			modelEffects: [modelEffects(ScopedItem, [{ action: 'created', afterCommit: listener }])],
		}),
	],
});

await app.start();
try {
	await app.run(async (scope) => {
		const primary = scope.resolve(DATABASE_SESSION_TOKEN);
		const secondary = primary.connection('secondary');
		const rootModel = primary.model(ScopedItem);

		assert.notEqual(primary, secondary);
		assert.notEqual(rootModel, secondary.model(ScopedItem));
		assert.equal(primary.model(ScopedItem), rootModel);
		assert.equal(secondary.model(ScopedItem), secondary.model(ScopedItem));

		const rollback = new Error("Roll back the application's selected write");
		let readStale: (() => ReturnType<typeof findScoped>) | undefined;

		await assert.rejects(
			primary.transaction(async (transaction) => {
				const bound = transaction.model(ScopedItem);

				assert.notEqual(bound, rootModel);
				const inserted = await bound.create({ scope: 'north', label: 'uncommitted' });

				assert.ok(inserted instanceof ScopedItem);
				assert.equal(inserted.modelLabel(), 'application-owned model');
				assert.deepEqual(await findScoped(transaction), [inserted.toObject()]);
				readStale = () => findScoped(transaction);
				assert.deepEqual(events, [], 'Events must remain deferred before rollback.');
				throw rollback;
			}),
			(error) => error === rollback,
		);
		assert.ok(readStale);
		await assert.rejects(async () => readStale?.());
		assert.deepEqual(await findScoped(primary), []);
		assert.deepEqual(await findScoped(secondary), []);
		assert.deepEqual(events, [], 'Rolled-back writes must not publish model events.');

		const committed = await secondary.transaction(async (transaction) => {
			const inserted = await transaction.model(ScopedItem).create({
				scope: 'north',
				label: 'committed',
			});

			assert.deepEqual(events, [], 'Events must remain deferred until native commit.');
			return inserted.toObject();
		});
		assert.deepEqual(events, [committed]);

		const outsideScope = await primary.table(modelTable(ScopedItem)).create({
			scope: 'south',
			label: 'another business scope',
		});

		assert.notEqual(outsideScope.id, committed.id);
		const concurrent = await Promise.all([
			findScoped(primary),
			findScoped(secondary),
			findScoped(primary),
		]);

		for (const rows of concurrent) assert.deepEqual(rows, [committed]);
		assert.deepEqual(
			await secondary.table(modelTable(ScopedItem)).findById(committed.id),
			committed,
		);

		if (process.env.STRATA_QUALIFY_MODEL_WRITE_HOOKS === 'true') {
			await hooks.verify(primary);
			console.log(
				'PASS installed model write hooks: sync/async dispatch, stale fields, failure and retry',
			);
		}
		console.log(
			'PASS installed model sessions: private state, named connections, rollback and commit events',
		);
	});
} finally {
	await app.stop();
}
