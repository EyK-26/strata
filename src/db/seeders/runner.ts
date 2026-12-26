import { type FixtureSchemaOptions, withFixtureSchema } from '../fixtureSchemaOwner';

import seedFixture from './0001_seed_fixture';
import seedUsers from './0002_seed_users';
import seedNotifications from './0003_seed_notifications';
import type { SeederDatabase } from './types';

const seeders = [seedFixture, seedUsers, seedNotifications];

/** Compose fresh+seed on the same selected executor; no nested command owner. */
export async function seedSelectedDatabase(database: SeederDatabase): Promise<number> {
	for (const seeder of seeders) {
		console.log(`Seeding ${seeder.name}...`);
		await seeder.run(database);
	}

	return seeders.length;
}

async function seedDatabase(options: FixtureSchemaOptions = {}): Promise<void> {
	const count = await withFixtureSchema(seedSelectedDatabase, options);

	console.log(`Ran ${count} seeder(s).`);
}

export { seedDatabase };
