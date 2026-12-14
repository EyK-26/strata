import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { migrateDatabase, rollbackDatabase } from '../../src/db/migrations/runner';
import { seedDatabase } from '../../src/db/seeders/runner';
import { captureConsole } from '../unit/cli/helpers';

test('the fixture schema migrates, seeds and rolls back completely in its own database', async () => {
	if (!process.env.MIGRATION_DATABASE_URL) {
		throw new Error('MIGRATION_DATABASE_URL required');
	}

	const control = new SQL({ ...postgresUrlOptions(process.env.MIGRATION_DATABASE_URL), max: 1 });

	const name = `seeded_fixture_${crypto.randomUUID().replaceAll('-', '')}_test`;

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
		db = new SQL({ ...postgresUrlOptions(url.href), max: 1 });
		const [organizations] = await db.unsafe<{ n: number }[]>(
			'SELECT count(*)::int AS n FROM organization',
		);

		expect(organizations?.n).toBe(2);

		const rolledBack = captureConsole();

		try {
			await rollbackDatabase({ databaseUrl: url.href });
		} finally {
			rolledBack.restore();
		}

		const migrationCount = (await Array.fromAsync(new Bun.Glob('0*.ts').scan('src/db/migrations')))
			.length;

		expect(rolledBack.logs.at(-1)).toBe(`Rolled back ${migrationCount} migration(s).`);
		const tables = await db.unsafe<{ name: string }[]>(
			"SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
		);

		expect(tables.map(({ name }) => name)).toEqual(['framework_migrations']);
	} finally {
		await db?.close();
		await control.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
		await control.close();
	}
}, 30_000);
