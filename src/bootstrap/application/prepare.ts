/** Phase 3 of a boot: the servers it needs, checked and migrated over connections it closes. */

import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import type { DatabaseSession } from '#core/database/session';

import { migrationInventoryCheck } from '../databaseReadiness';
import { assertOperationsDatabase } from '../operationsDatabase';
import { assertRedisServerVersion } from '../redisServerVersion';
import { withDatabaseConnection } from '../resolvedDatabase';

import type { Declared } from './declare';
import { assertStoredEmailForm } from './storedEmailForm';

export interface Prepared extends Declared {
	/** Whether the database has recorded every migration this deployment ships. */
	readonly migrated: (database: Pick<DatabaseSession, 'execute'>) => Promise<boolean>;
}

/**
 * Accounts stored the other way than `encryptEmail` says would lock everyone out. A command
 * converts them, so it is not refused; with workspaces only the operations login reads every account.
 */
async function assertStoredAddresses(declared: Declared): Promise<void> {
	const { dbOptions, definition, env, logger, mode, privileged } = declared;

	const directory = definition.accounts.accounts;

	if (!directory || mode === 'command') {
		return;
	}

	await withDatabaseConnection(privileged ?? dbOptions, (execute) =>
		assertStoredEmailForm(
			execute,
			privileged ? 'operations' : 'runtime',
			directory.encryptEmail ? resolveFieldEncryptionKeyring(env)?.keyring : undefined,
			logger,
		),
	);
}

export async function prepare(declared: Declared): Promise<Prepared> {
	const { dbOptions, definition, env, inspecting, logger, mode, options, privileged } = declared;

	if (inspecting) {
		return Object.freeze({ ...declared, migrated: migrationInventoryCheck([]) });
	}

	const redisUrl = env.REDIS_URL?.trim();

	// An unsupported Redis refuses the boot before any schema side effect.
	if (redisUrl) {
		await assertRedisServerVersion(redisUrl, { warn: (message) => logger.warn(message) });
	}

	const { loadMigrations, migrateFromBoot } = definition.migrations;

	const serving = mode === 'http';

	const inventory = await migrateFromBoot(env, dbOptions, options.migrate === true, serving);

	if (privileged) {
		await assertOperationsDatabase(privileged, undefined, dbOptions);
	}

	await assertStoredAddresses(declared);

	return Object.freeze({
		...declared,
		// Other modes read the migration files only if asked whether the schema is ready.
		migrated: serving
			? migrationInventoryCheck(inventory)
			: async (database: Pick<DatabaseSession, 'execute'>) =>
					migrationInventoryCheck(await loadMigrations())(database),
	});
}
