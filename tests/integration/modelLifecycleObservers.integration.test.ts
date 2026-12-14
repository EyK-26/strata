import { expect, test } from 'bun:test';

import { type ServiceDeclaration, valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import {
	type AfterCommitRepositoryListener,
	modelEffects,
	type ModelObserver,
	type TransactionalRepositoryListener,
} from '@getstrata/core/database/definitions';
import { RecordNotFoundError } from '@getstrata/core/database/errors';
import { defineModel, field, type ModelAttributes } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';

import { withIsolatedBoundDatabase } from '../helpers/isolatedBoundDatabase';

const First = createServiceToken<ModelObserver<Note>>('lifecycle.first');

const Second = createServiceToken<ModelObserver<Note>>('lifecycle.second');

class Note extends defineModel({
	table: 'observer_records',
	fields: { id: field.number(), label: field.string(), deleted_at: field.timestamp().nullable() },
	softDeletes: true,
}) {
	static $timestamps = false;
	static $fillable = ['label'];
	static $observers = [First, Second];
}

type Row = ModelAttributes<Note>;

const DuringRestore = createServiceToken<TransactionalRepositoryListener<Row, 'id'>>(
	'lifecycle.restore.transactional',
);

const DuringForce = createServiceToken<TransactionalRepositoryListener<Row, 'id', 'force-deleted'>>(
	'lifecycle.force.transactional',
);

const AfterRestore = createServiceToken<AfterCommitRepositoryListener<Row>>(
	'lifecycle.restore.afterCommit',
);

const AfterForce = createServiceToken<AfterCommitRepositoryListener<{ id: number }>>(
	'lifecycle.force.afterCommit',
);

function observers(events: string[], owner: string): ModelObserver<Note> {
	return {
		retrieved: () => {
			events.push(`retrieved:${owner}`);
		},
		saving: () => {
			events.push(`saving:${owner}`);
		},
		saved: () => {
			events.push(`saved:${owner}`);
		},
		updating: () => {
			events.push(`updating:${owner}`);
		},
		updated: () => {
			events.push(`updated:${owner}`);
		},
		deleting: () => {
			events.push(`deleting:${owner}`);
		},
		deleted: () => {
			events.push(`deleted:${owner}`);
		},
		async forceDeleting(note) {
			await Promise.resolve();
			expect(note.id).toBe(1);
			expect(() => note.forceDelete()).toThrow('Concurrent model mutation.');
			events.push(`forceDeleting:${owner}`);
		},
		async forceDeleted(note) {
			await Promise.resolve();
			expect(note.id).toBe(1);
			events.push(`forceDeleted:${owner}`);
		},
		async restoring(note) {
			await Promise.resolve();
			expect(note.get('deleted_at')).not.toBeNull();
			expect(() => note.restore()).toThrow('Concurrent model mutation.');
			events.push(`restoring:${owner}`);
		},
		async restored(note) {
			await Promise.resolve();
			expect(note.get('deleted_at')).toBeNull();
			events.push(`restored:${owner}`);
		},
	};
}

async function usingModels(
	events: string[],
	work: (database: DatabaseSession) => Promise<void>,
	hooks: readonly [ModelObserver<Note>, ModelObserver<Note>] = [
		observers(events, 'first'),
		observers(events, 'second'),
	],
	listeners: boolean | 'afterCommit' = false,
): Promise<void> {
	const services: ServiceDeclaration[] = [
		valueService(First, hooks[0]),
		valueService(Second, hooks[1]),
	];

	if (listeners) {
		services.push(
			valueService(DuringRestore, async ({ session, row }) => {
				expect(row.deleted_at).toBeNull();
				const stored = await session.execute<{ deleted_at: Date | null }>({
					text: 'SELECT deleted_at FROM observer_records WHERE id=$1',
					params: [row.id],
				});

				expect(stored[0]?.deleted_at).toBeNull();
				events.push('transactional:restored');
			}),
			valueService(DuringForce, async ({ session, row }) => {
				expect(Object.keys(row)).toEqual(['id']);
				expect(row.id).toBe(1);
				const stored = await session.execute({
					text: 'SELECT id FROM observer_records WHERE id=$1',
					params: [row.id],
				});

				expect([...stored]).toEqual([]);
				events.push('transactional:force-deleted');
			}),
			valueService(AfterRestore, (row) => {
				expect(row.deleted_at).toBeNull();
				events.push('afterCommit:restored');
			}),
			valueService(AfterForce, (row) => {
				expect(row).toEqual({ id: 1 });
				events.push('afterCommit:force-deleted');
			}),
		);
	}

	await withIsolatedBoundDatabase(
		'lifecycle_observers',
		{
			definition: {
				default: 'main',
				models: [Note],
				repositoryEffects: listeners
					? [
							modelEffects(Note, [
								{
									action: 'restored',
									...(listeners === true ? { transactional: DuringRestore } : {}),
									afterCommit: AfterRestore,
								},
								{
									action: 'force-deleted',
									...(listeners === true ? { transactional: DuringForce } : {}),
									afterCommit: AfterForce,
								},
							]),
						]
					: [],
			},
			services,
			observe: ({ text }) => {
				if (/^UPDATE\b/i.test(text)) {
					events.push('sql:update');
				}

				if (/^DELETE\b/i.test(text)) {
					events.push('sql:delete');
				}
			},
		},
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE observer_records(id INTEGER PRIMARY KEY,label TEXT,deleted_at TIMESTAMPTZ)',
				params: [],
			});
			await database.execute({
				text:
					'INSERT INTO observer_records VALUES ' +
					"(1,'active',NULL),(2,'trashed','2020-01-01T00:00:00Z')",
				params: [],
			});
			await work(database);
		},
	);
}

const restoredOrder = [
	'restoring:first',
	'restoring:second',
	'sql:update',
	'transactional:restored',
	'restored:first',
	'restored:second',
];

const forceOrder = [
	'forceDeleting:first',
	'forceDeleting:second',
	'sql:delete',
	'transactional:force-deleted',
	'forceDeleted:first',
	'forceDeleted:second',
];

test('lifecycle hooks run once around SQL, listeners and restored state', async () => {
	const events: string[] = [];

	await usingModels(
		events,
		async (database) => {
			await database.transaction(async (tx) => {
				const trashed = await tx.model(Note).withTrashed().findOrFail(2);

				const active = await tx.model(Note).findOrFail(1);

				events.length = 0;
				expect(await trashed.restore()).toBe(trashed);
				expect(events).toEqual(restoredOrder);
				expect(await active.forceDelete()).toBe(true);
				expect(events).toEqual([...restoredOrder, ...forceOrder]);
				events.push('transaction:body-complete');
			});

			expect(events).toEqual([
				...restoredOrder,
				...forceOrder,
				'transaction:body-complete',
				'afterCommit:restored',
				'afterCommit:force-deleted',
			]);
			const rows = await database.execute<{ id: number; deleted_at: Date | null }>({
				text: 'SELECT id,deleted_at FROM observer_records ORDER BY id',
				params: [],
			});

			expect([...rows]).toEqual([{ id: 2, deleted_at: null }]);
		},
		undefined,
		true,
	);
});

test('before-hook false and errors stop later observers and issue no lifecycle write', async () => {
	const events: string[] = [];

	const failure = new Error('before observer failure');

	let throwing = false;

	const before = async (event: string) => {
		await Promise.resolve();
		events.push(event);

		if (throwing) {
			throw failure;
		}

		return false;
	};

	await usingModels(
		events,
		async (database) => {
			const active = await database.model(Note).findOrFail(1);

			const trashed = await database.model(Note).withTrashed().findOrFail(2);

			for (throwing of [false, true]) {
				events.length = 0;

				if (throwing) {
					await expect(active.forceDelete()).rejects.toBe(failure);
				} else {
					expect(await active.forceDelete()).toBe(false);
				}

				expect(events).toEqual(['forceDeleting:first']);
				events.length = 0;

				if (throwing) {
					await expect(trashed.restore()).rejects.toBe(failure);
				} else {
					expect(await trashed.restore()).toBeNull();
				}

				expect(events).toEqual(['restoring:first']);
				expect(trashed.get('deleted_at')).not.toBeNull();
			}

			const rows = await database.execute<{ id: number; trashed: boolean }>({
				text: 'SELECT id,deleted_at IS NOT NULL AS trashed FROM observer_records ORDER BY id',
				params: [],
			});

			expect([...rows]).toEqual([
				{ id: 1, trashed: false },
				{ id: 2, trashed: true },
			]);
		},
		[
			{
				forceDeleting: () => before('forceDeleting:first'),
				restoring: () => before('restoring:first'),
				forceDeleted: () => {
					events.push('unexpected forceDeleted');
				},
				restored: () => {
					events.push('unexpected restored');
				},
			},
			observers(events, 'second'),
		],
	);
});

test('missing rows have before hooks but no after hooks or repository listeners', async () => {
	const events: string[] = [];

	await usingModels(
		events,
		async (database) => {
			await database.transaction(async (tx) => {
				const active = await tx.model(Note).findOrFail(1);

				const trashed = await tx.model(Note).withTrashed().findOrFail(2);

				await tx.execute({ text: 'DELETE FROM observer_records', params: [] });
				events.length = 0;
				expect(await active.forceDelete()).toBe(false);
				expect(await trashed.restore()).toBeNull();
				expect(trashed.get('deleted_at')).not.toBeNull();
			});

			expect(events).toEqual([
				'forceDeleting:first',
				'forceDeleting:second',
				'sql:delete',
				'restoring:first',
				'restoring:second',
				'sql:update',
			]);
		},
		undefined,
		true,
	);
});

test('transactional listener admission rejects before either new before hook', async () => {
	const events: string[] = [];

	await usingModels(
		events,
		async (database) => {
			const active = await database.model(Note).findOrFail(1);

			const trashed = await database.model(Note).withTrashed().findOrFail(2);

			events.length = 0;
			await expect(active.forceDelete()).rejects.toThrow(
				'Transactional listeners require an explicit transaction.',
			);
			await expect(trashed.restore()).rejects.toThrow(
				'Transactional listeners require an explicit transaction.',
			);
			expect(events).toEqual([]);
		},
		undefined,
		true,
	);
});

test('outer rollback restores state without replaying hooks or commit listeners', async () => {
	const events: string[] = [];

	let restored: Note | undefined;

	await usingModels(
		events,
		async (database) => {
			await database.transaction(async (outer) => {
				await outer.transaction(async (child) => {
					restored = await child.model(Note).withTrashed().findOrFail(2);
					const active = await child.model(Note).findOrFail(1);

					events.length = 0;
					await restored.restore();
					await active.forceDelete();
					expect(events).toEqual([...restoredOrder, ...forceOrder]);
				});
				outer.requestRollback();
			});

			expect(restored?.get('deleted_at')).not.toBeNull();
			expect(events).toEqual([...restoredOrder, ...forceOrder]);
			const rows = await database.execute<{ id: number; trashed: boolean }>({
				text: 'SELECT id,deleted_at IS NOT NULL AS trashed FROM observer_records ORDER BY id',
				params: [],
			});

			expect([...rows]).toEqual([
				{ id: 1, trashed: false },
				{ id: 2, trashed: true },
			]);
		},
		undefined,
		true,
	);
});

test.each(['forceDelete', 'restore'] as const)(
	'an error in the %s after hook rolls back SQL and discards commit listeners',
	async (operation) => {
		const events: string[] = [];

		const failure = new Error('after observer failure');

		await usingModels(
			events,
			async (database) => {
				let observed: Note | undefined;

				await expect(
					database.transaction(async (tx) => {
						observed =
							operation === 'restore'
								? await tx.model(Note).withTrashed().findOrFail(2)
								: await tx.model(Note).findOrFail(1);
						events.length = 0;
						await observed[operation]();
					}),
				).rejects.toBe(failure);
				expect(events).toEqual(
					operation === 'restore'
						? ['restoring:first', 'sql:update', 'transactional:restored', 'restored:first']
						: [
								'forceDeleting:first',
								'sql:delete',
								'transactional:force-deleted',
								'forceDeleted:first',
							],
				);

				if (operation === 'restore') {
					expect(observed?.get('deleted_at')).not.toBeNull();
				}

				const rows = await database.execute<{ id: number; trashed: boolean }>({
					text: 'SELECT id,deleted_at IS NOT NULL AS trashed FROM observer_records ORDER BY id',
					params: [],
				});

				expect([...rows]).toEqual([
					{ id: 1, trashed: false },
					{ id: 2, trashed: true },
				]);
			},
			[
				{
					restoring: () => {
						events.push('restoring:first');
					},
					forceDeleting: () => {
						events.push('forceDeleting:first');
					},
					restored: () => {
						events.push('restored:first');
						throw failure;
					},
					forceDeleted: () => {
						events.push('forceDeleted:first');
						throw failure;
					},
				},
				{},
			],
			true,
		);
	},
);

test('autocommit listeners retain publication order before after observers', async () => {
	const events: string[] = [];

	await usingModels(
		events,
		async (database) => {
			const trashed = await database.model(Note).withTrashed().findOrFail(2);

			const active = await database.model(Note).findOrFail(1);

			events.length = 0;
			expect(await trashed.restore()).toBe(trashed);
			expect(await active.forceDelete()).toBe(true);
			expect(events).toEqual([
				'restoring:first',
				'restoring:second',
				'sql:update',
				'afterCommit:restored',
				'restored:first',
				'restored:second',
				'forceDeleting:first',
				'forceDeleting:second',
				'sql:delete',
				'afterCommit:force-deleted',
				'forceDeleted:first',
				'forceDeleted:second',
			]);
		},
		undefined,
		'afterCommit',
	);
});

test('delete reflects the stored tombstone and force delete clears existence until rollback', async () => {
	await usingModels([], async (database) => {
		let deleted: Note | undefined;

		await database.transaction(async (tx) => {
			const note = await tx.model(Note).findOrFail(1);

			deleted = note;
			note.set('label', 'pending');
			expect(await note.delete()).toBeTrue();
			expect(note.$exists).toBeTrue();
			expect(note.get('label')).toBe('pending');
			const trashed = await tx.model(Note).withTrashed().findOrFail(1);

			expect(trashed.get('deleted_at')).not.toBeNull();
			expect(note.get('deleted_at')).toEqual(trashed.get('deleted_at'));
			expect(await note.forceDelete()).toBeTrue();
			expect(note.$exists).toBeFalse();
			tx.requestRollback();
		});
		expect(deleted?.$exists).toBeTrue();
		expect(deleted?.get('deleted_at')).toBeNull();
		expect(deleted?.get('label')).toBe('pending');
		const trashed = await database.model(Note).withTrashed().findOrFail(2);

		expect(await trashed.delete()).toBeFalse();
		await expect(trashed.update({ label: 'prevented' })).rejects.toThrow(RecordNotFoundError);
		expect((await database.model(Note).withTrashed().findOrFail(2)).get('label')).toBe('trashed');
	});
});
