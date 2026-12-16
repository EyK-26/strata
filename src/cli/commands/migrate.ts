import { assertFixtureSchema } from '../../bootstrap/schemaTarget.ts';

/** Private framework fixture command; generated apps use their own published CLI adapters. */
async function migrateCommand(...args: string[]): Promise<void> {
	assertFixtureSchema();
	const { migrateDatabase } = await import('../../db/migrations/runner');

	await migrateDatabase();

	if (args.includes('--seed')) {
		const { seedCommand } = await import('./seed');

		await seedCommand();
	}
}

export { migrateCommand };
