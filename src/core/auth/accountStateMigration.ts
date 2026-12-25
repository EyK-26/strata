import { migrationFactoryOptions } from '../database/migrations/factoryOptions';
import { whileTablesEmptySql } from '../database/migrations/rollbackGuard';
import type { Migration } from '../database/migrations/types';
import { Schema } from '../database/schema';

interface AccountStateMigrationOptions {
	sessions?: boolean;
}

/**
 * Adds account state (`is_active`, `auth_version`) to the standard users table, and to sessions
 * when asked; a migration, never run during authentication.
 */
function createAccountStateMigration(
	name: string,
	accountStateOptions?: AccountStateMigrationOptions,
): Migration {
	const options = migrationFactoryOptions('createAccountStateMigration', accountStateOptions, [
		'sessions',
	]);

	return {
		name,
		async up(db) {
			await Schema.run(db, (schema) => {
				schema.table('users', (table) => {
					table.boolean('is_active').default(true);
					table.integer('auth_version').default(0).check('auth_version >= 0');
				});

				if (options.sessions) {
					schema.table('sessions', (table) => {
						table.integer('auth_version').default(0).check('auth_version >= 0');
					});
				}
			});
		},
		async down(db, context) {
			const drops = [
				'ALTER TABLE users DROP COLUMN auth_version, DROP COLUMN is_active',
				...(options.sessions ? ['ALTER TABLE sessions DROP COLUMN auth_version'] : []),
			];

			if (context?.operation === 'fresh') {
				for (const statement of drops) {
					await db.unsafe(statement);
				}

				return;
			}

			await db.unsafe(
				whileTablesEmptySql({
					tables: ['users'],
					message: 'Cannot roll back account state while there are users.',
					statements: drops,
				}),
			);
		},
	};
}

export type { AccountStateMigrationOptions };
export { createAccountStateMigration };
