/** Compiled against source and packed package exports; not executed. */
import { createServiceToken } from '@getstrata/core/contracts/token';
import { Model } from '@getstrata/core/database/model';

class Note extends Model<Row, 'id'> {}

import {
	type AfterCommitModelListener,
	type AfterCommitModelRegistration,
	defineModel,
	modelEffects,
} from '@getstrata/core/database/definitions';
import { defineTable } from '@getstrata/core/database/table';

type Row = { id: number };

export function afterCommitRegistrationContract(): void {
	const note = defineModel({
		name: 'after-commit-contract',
		table: defineTable<Row, 'id'>({ name: 'notes', primaryKey: 'id', columns: ['id'] }),
		dependencies: [] as const,
		attributes: {},
		construct: (state, binding) => new Note(state, binding),
	});

	const listener = createServiceToken<AfterCommitModelListener<Row>>('ordinary-after-commit');

	const registration =
		createServiceToken<AfterCommitModelRegistration<Row>>('prepared-after-commit');

	const key = Object.freeze({});

	const prepared: AfterCommitModelRegistration<Row> = {
		register(row, schedule) {
			const id: number = row.id;

			return schedule(
				() => {
					void id;
				},
				{
					key,
					collect(identity) {
						const owned: object = identity;

						void owned;
					},
				},
			);
		},
	};

	modelEffects(note, [
		{ action: 'created', afterCommit: listener },
		{ action: 'updated', afterCommit: registration },
	]);
	// @ts-expect-error Post-commit registrations are not transactional listeners.
	modelEffects(note, [{ action: 'created', transactional: registration }]);
	void prepared;
}
