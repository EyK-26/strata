/** Compiled against source and packed package exports; not executed. */
import { createServiceToken } from '@getstrata/core/contracts/token';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import {
	type AfterCommitRepositoryListener,
	type AfterCommitRepositoryRegistration,
	defineRepository,
	repositoryEffects,
} from '@getstrata/core/database/definitions';
import { defineTable } from '@getstrata/core/database/table';

type Row = { id: number };

export function afterCommitRegistrationContract(): void {
	const repository = defineRepository({
		name: 'after-commit-contract',
		table: defineTable<Row, 'id'>({ name: 'notes', primaryKey: 'id', columns: ['id'] }),
		dependencies: [] as const,
		create: (binding) => new BaseRepository(binding),
	});

	const listener = createServiceToken<AfterCommitRepositoryListener<Row>>('ordinary-after-commit');

	const registration =
		createServiceToken<AfterCommitRepositoryRegistration<Row>>('prepared-after-commit');

	const key = Object.freeze({});

	const prepared: AfterCommitRepositoryRegistration<Row> = {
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

	repositoryEffects(repository, [
		{ action: 'created', afterCommit: listener },
		{ action: 'updated', afterCommit: registration },
	]);
	// @ts-expect-error Post-commit registrations are not transactional listeners.
	repositoryEffects(repository, [{ action: 'created', transactional: registration }]);
	void prepared;
}
