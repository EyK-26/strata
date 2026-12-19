import { pathToFileURL } from 'node:url';

import { isProductionEnv } from '@getstrata/core/runtime/appEnv';

import type { StrataAppConfig } from '../types.ts';

type MigrateModule = {
	migrate?: (
		environment?: Readonly<Record<string, string | undefined>>,
	) => Promise<number> | Promise<void> | number | void;
	seed?: (environment?: Readonly<Record<string, string | undefined>>) => Promise<void> | void;
	fresh?: (environment?: Readonly<Record<string, string | undefined>>) => Promise<void> | void;
	close?: () => Promise<void> | void;
};

async function importEntry(path: string): Promise<MigrateModule> {
	return (await import(pathToFileURL(path).href)) as MigrateModule;
}

/**
 * Pooled drivers keep the event loop alive, so a migrate that
 * finished its work would otherwise hang until the process is killed.
 */
async function closeEntry(entry: MigrateModule): Promise<void> {
	if (typeof entry.close === 'function') {
		await entry.close();
	}
}

/**
 * The test databases that `bun test` reads through testEnvironment(): TEST_DATABASE_URL for the
 * runtime role, TEST_MIGRATION_DATABASE_URL for the owner and, with RLS,
 * TEST_OPERATIONS_DATABASE_URL.
 */
export function testDatabaseEnvironment(
	input: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> {
	const runtime = input.TEST_DATABASE_URL?.trim();

	const migration = input.TEST_MIGRATION_DATABASE_URL?.trim();

	if (!runtime || !migration) {
		throw new Error(
			'migrate --test needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL (see .env.example).',
		);
	}

	const operations = input.TEST_OPERATIONS_DATABASE_URL?.trim();

	return Object.freeze({
		...input,
		APP_ENV: 'test',
		NODE_ENV: 'test',
		DATABASE_URL: runtime,
		APP_DATABASE_URL: runtime,
		MIGRATION_DATABASE_URL: migration,
		OPERATIONS_DATABASE_URL: operations || undefined,
	});
}

async function migrateCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	const environment = args.includes('--test')
		? testDatabaseEnvironment(process.env)
		: Object.freeze({ ...process.env });

	if (!app.migrate) {
		throw new Error(
			'No migrate entry found. Add src/db/migrate.ts or set migrate in strata.config.ts.',
		);
	}

	const entry = await importEntry(app.migrate);

	if (typeof entry.migrate !== 'function') {
		throw new Error(`${app.migrate} must export a migrate() function.`);
	}

	if (args.includes('--seed') && typeof entry.seed !== 'function') {
		throw new Error('--seed requires a seed() export on the migration entry.');
	}

	let applied: unknown;

	try {
		applied = await entry.migrate(environment);

		if (args.includes('--seed') && typeof entry.seed === 'function') {
			await entry.seed(environment);
		}
	} finally {
		await closeEntry(entry);
	}
	console.log(
		typeof applied === 'number'
			? applied === 0
				? 'No pending migrations.'
				: `Applied ${applied} migration(s).`
			: 'Migrations applied.',
	);
}

async function migrateFreshCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	const environment = Object.freeze({ ...process.env });

	if (args.some((arg) => arg !== '--seed')) {
		throw new Error('migrate:fresh supports only --seed.');
	}

	if (isProductionEnv(environment)) {
		throw new Error('migrate:fresh is only available in development/test environments.');
	}

	if (app.fresh) {
		const entry = await importEntry(app.fresh);

		if (typeof entry.fresh !== 'function') {
			throw new Error(`${app.fresh} must export a fresh() function.`);
		}

		const seedEntry = args.includes('--seed')
			? typeof entry.seed === 'function'
				? entry
				: app.migrate
					? await importEntry(app.migrate)
					: undefined
			: undefined;

		if (args.includes('--seed') && typeof seedEntry?.seed !== 'function') {
			throw new Error('--seed requires a seed() export on the migration or fresh entry.');
		}

		try {
			await entry.fresh(environment);

			if (seedEntry?.seed) {
				await seedEntry.seed(environment);
			}
		} finally {
			await closeEntry(entry);

			if (seedEntry && seedEntry !== entry) {
				await closeEntry(seedEntry);
			}
		}
		console.log('Database reset and migrated.');

		return;
	}

	throw new Error(
		'No migrate:fresh entry found. Add src/db/fresh.ts or register a migrate:fresh command.',
	);
}

export { migrateCommand, migrateFreshCommand };
