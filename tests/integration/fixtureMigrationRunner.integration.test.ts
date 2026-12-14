import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import {
	ensureMigrationsTable,
	freshDatabase,
	getMigrationStatus,
} from '../../src/db/migrations/runner';
import { captureConsole } from '../unit/cli/helpers';

async function quietly<T>(work: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
	const output = captureConsole();

	try {
		return { result: await work(), logs: output.logs };
	} finally {
		output.restore();
	}
}

test('the fixture runner creates history, then refreshes with and without seed data', async () => {
	if (!process.env.MIGRATION_DATABASE_URL) {
		throw new Error('MIGRATION_DATABASE_URL required');
	}

	const control = new SQL({ ...postgresUrlOptions(process.env.MIGRATION_DATABASE_URL), max: 1 });

	const name = `fresh_fixture_${crypto.randomUUID().replaceAll('-', '')}_test`;

	const url = new URL(process.env.MIGRATION_DATABASE_URL);

	url.pathname = `/${name}`;
	const databaseUrl = url.href;

	let db: SQL | undefined;

	try {
		await control.unsafe(`CREATE DATABASE ${name}`);
		db = new SQL({ ...postgresUrlOptions(databaseUrl), max: 1 });

		await ensureMigrationsTable({ databaseUrl });
		expect(await db.unsafe("SELECT to_regclass('framework_migrations')::text AS name")).toEqual([
			{ name: 'framework_migrations' },
		]);
		const pending = await getMigrationStatus({ databaseUrl });

		expect(pending.length).toBeGreaterThan(0);
		expect(pending.every((status) => status.status === 'pending')).toBe(true);

		const seeded = await quietly(() => freshDatabase({ databaseUrl, seed: true }));

		expect(seeded.logs.filter((line) => line.startsWith('Refreshing '))).toHaveLength(
			pending.length,
		);
		expect(seeded.logs.at(-1)).toBe('Database reset complete.');
		expect((await db.unsafe('SELECT count(*)::int AS n FROM organization'))[0].n).toBe(2);
		expect((await db.unsafe('SELECT count(*)::int AS n FROM users'))[0].n).toBe(2);

		const unseeded = await quietly(() => freshDatabase({ databaseUrl }));

		expect(unseeded.logs.at(-1)).toBe('Database reset complete.');
		expect((await db.unsafe('SELECT count(*)::int AS n FROM organization'))[0].n).toBe(0);
		expect(
			(await getMigrationStatus({ databaseUrl })).every((status) => status.status === 'up'),
		).toBe(true);
	} finally {
		await db?.close();
		await control.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
		await control.close();
	}
}, 60_000);
