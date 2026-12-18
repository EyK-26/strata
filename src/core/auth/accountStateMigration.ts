import { migrationFactoryOptions } from '../database/migrations/factoryOptions';
import { guardMigrationRollback } from '../database/migrations/rollbackGuard';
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
			await guardMigrationRollback(context, {
				hasHistory: () => true,
				message:
					'Removing account state requires an explicit administrative credential-reset procedure.',
			});
			await Schema.run(db, (schema) => {
				schema.table('users', (table) => {
					table.dropColumn('auth_version');
					table.dropColumn('is_active');
				});

				if (options.sessions) {
					schema.table('sessions', (table) => table.dropColumn('auth_version'));
				}
			});
		},
	};
}

export type { AccountStateMigrationOptions };
export { createAccountStateMigration };
