import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrateCommand } from '../../../packages/strata-cli/src/commands/migrate.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	renderMigrateTs,
	renderRollbackTs,
} from '../../../packages/strata-starter/src/renderMigrations.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

import { captureConsole } from './helpers';

for (const [result, summary] of [
	['0', 'No pending migrations.'],
	['2', 'Applied 2 migration(s).'],
	['undefined', 'Migrations applied.'],
] as const) {
	test(`migration entry return ${result} produces an accurate summary after cleanup`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-migrate-output-'));

		const output = captureConsole();

		try {
			const path = join(root, 'migrate.ts');

			const progress =
				result === '2'
					? 'console.log("Migrating 0001_first...");console.log("Migrating 0002_second...");'
					: '';

			await writeFile(
				path,
				`
export function migrate(){
  ${progress}
  return ${result};
}
export function seed(){console.log("seeded");}
export function close(){console.log("closed");}
`,
			);
			await migrateCommand({ root, migrate: path }, ['--seed']);
			expect(output.logs).toEqual([
				...(result === '2' ? ['Migrating 0001_first...', 'Migrating 0002_second...'] : []),
				'seeded',
				'closed',
				summary,
			]);
		} finally {
			output.restore();
			await rm(root, { recursive: true, force: true });
		}
	});
}

test('migration failure names attempted work, closes the entry and reports no success', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-migrate-error-'));

	const output = captureConsole();

	try {
		const path = join(root, 'migrate.ts');

		await writeFile(
			path,
			`
export function migrate(){
  console.log("Migrating 0001_broken...");
  throw new Error("migration failed");
}
export function close(){console.log("closed");}
`,
		);
		await expect(migrateCommand({ root, migrate: path }, [])).rejects.toThrow('migration failed');
		expect(output.logs).toEqual(['Migrating 0001_broken...', 'closed']);
	} finally {
		output.restore();
		await rm(root, { recursive: true, force: true });
	}
});

test('generated migrations connect native progress and return the applied count', () => {
	const plan = compileStarterFeatures(
		fixtureLayers(parseFixtureArgs(['--frontend=api', '--auth=headers', '--yes'])),
	);

	const source = renderMigrateTs(plan);

	expect(source).toContain('return withMigrationDatabase(async (db) => {');
	expect(source).toContain('return migrateDatabase(db, await loadStarterMigrations(), {');
	expect(source).toMatch(/onMigration: \(name\) => console\.log\(`Migrating \$\{name\}\.\.\.`\)/);
	expect(source).toContain('const applied = await migrate();');
	expect(source).toContain('No pending migrations.');
	expect(source).not.toContain('Database migrated.');
});

test('generated rollback logs the completed steps if a later migration fails', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-rollback-output-'));

	const output = captureConsole();

	try {
		const path = join(root, 'rollback.ts');

		await writeFile(
			join(root, 'fixture.ts'),
			`
export function databaseEnvironment(input) { return input; }
export async function ensureAppDatabase() {}
export async function loadStarterMigrations() { return []; }
export async function withMigrationDatabase(work) { return work({}); }
export async function rollbackDatabase(db, definitions, { onMigration, onRolledBack }) {
	onMigration('0002_completed');
	onRolledBack?.('0002_completed');
	onMigration('0001_failed');
	throw new Error('forced down failure');
}
`,
		);
		await writeFile(path, renderRollbackTs().replaceAll(/from "[^"]+"/g, 'from "./fixture.ts"'));
		const { rollback } = await import(path);

		await expect(rollback({})).rejects.toThrow('forced down failure');
		expect(output.logs).toEqual([
			'Rolling back 0002_completed...',
			'Rolled back 0002_completed.',
			'Rolling back 0001_failed...',
		]);
	} finally {
		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});
