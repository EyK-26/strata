/** Compiled against source and packed package exports; not executed. */
import { createServiceToken } from '#core/contracts/token';
import { defineModel, field } from '#core/database/modelAuthoring';

class Note extends defineModel({ table: 'notes', fields: { id: field.number() } }) {}

import {
	type AfterCommitModelListener,
	type AfterCommitModelRegistration,
	modelEffects,
} from '#core/database/definitions';

type Row = { id: number };

export function afterCommitRegistrationContract(): void {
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

	modelEffects(Note, [
		{ action: 'created', afterCommit: listener },
		{ action: 'updated', afterCommit: registration },
	]);
	// @ts-expect-error Post-commit registrations are not transactional listeners.
	modelEffects(Note, [{ action: 'created', transactional: registration }]);
	void prepared;
}
