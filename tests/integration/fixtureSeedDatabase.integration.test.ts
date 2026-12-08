import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { migrateDatabase } from '../../src/db/migrations/runner';
import { seedDatabase } from '../../src/db/seeders/runner';
import { captureConsole } from '../unit/cli/helpers';

test('seedDatabase runs every fixture seeder in the selected database and reports the count', async () => {
	if (!process.env.MIGRATION_DATABASE_URL) {
		throw new Error('MIGRATION_DATABASE_URL required');
	}

	const control = new SQL({ url: process.env.MIGRATION_DATABASE_URL, max: 1 });

	const name = `seeded_fixture_${crypto.randomUUID().replaceAll('-', '')}`;

	const url = new URL(process.env.MIGRATION_DATABASE_URL);

	url.pathname = `/${name}`;
	let db: SQL | undefined;

	try {
		await control.unsafe(`CREATE DATABASE ${name}`);
		const migrated = captureConsole();

		try {
			await migrateDatabase({ databaseUrl: url.href });
		} finally {
			migrated.restore();
		}

		const output = captureConsole();

		try {
			await seedDatabase({ databaseUrl: url.href });
		} finally {
			output.restore();
		}

		expect(output.logs).toEqual([
			'Seeding 0001_seed_fixture...',
			'Seeding 0002_seed_users...',
			'Seeding 0003_seed_notifications...',
			'Ran 3 seeder(s).',
		]);
		db = new SQL({ url: url.href, max: 1 });
		const [organizations] = await db.unsafe<{ n: number }[]>(
			'SELECT count(*)::int AS n FROM organization',
		);

		expect(organizations?.n).toBe(2);
	} finally {
		await db?.close();
		await control.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
		await control.close();
	}
}, 30_000);
