import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import { generateProject, resolveTemplateRoot } from '../../../packages/create-strata/src/generate';
import { installApplicationPackages } from '../../helpers/applicationPackages';
import { writeFakeApplication } from '../../helpers/fakeApplication';
import type { IsolatedPostgres } from '../../helpers/isolatedPostgres';
import { withMigrationPostgres } from '../../helpers/migrationPostgres';

const root = resolve(import.meta.dir, '../../..');

/** The generated `.env.example` assignments; values are single-line, optionally quoted. */
function dotenvValues(source: string): Record<string, string> {
	const values: Record<string, string> = {};

	for (const line of source.split('\n')) {
		const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);

		if (match?.[1] !== undefined && match[2] !== undefined) {
			const value = match[2];

			const quoted = /^(["'])(.*)\1$/.exec(value);

			values[match[1]] = quoted?.[2] ?? value;
		}
	}

	return values;
}

const directories: string[] = [];

afterEach(async () => {
	for (const directory of directories.splice(0)) {
		await rm(directory, { recursive: true, force: true });
	}
});

test.each(['react', 'api'] as const)(
	'generated migration, seed and runtime use the captured environment snapshot from a different cwd (%s)',
	(frontend) =>
		withMigrationPostgres((database) => verifySnapshot(frontend, database), 'db_snapshot'),
);

async function verifySnapshot(
	frontend: string,
	database: IsolatedPostgres & { runtimeUrl: string },
) {
	const parent = await mkdtemp(join(tmpdir(), 'strata-database-snapshot-'));

	directories.push(parent);
	const directory = join(parent, 'app');

	generateProject({
		projectName: 'snapshot',
		targetDir: directory,
		flags: parseFlags(['snapshot', `--frontend=${frontend}`, '--tenancy=none', '--yes']),
		templateRoot: resolveTemplateRoot(),
	});
	await installApplicationPackages(directory);
	const keyring = JSON.stringify({
		version: 2,
		activeKeyId: 'fixture',
		encryptionKeys: { fixture: Buffer.alloc(32, 17).toString('base64') },
		lookupKey: Buffer.alloc(32, 241).toString('hex'),
	});

	const config = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));

	for (const [alias, paths] of Object.entries(config.compilerOptions.paths)) {
		config.compilerOptions.paths[alias] = (paths as string[]).map((path) => resolve(root, path));
	}

	config.compilerOptions.paths['#core/database/migrations/runner'] = [
		join(root, 'src/core/database/migrations/runner.ts'),
	];
	await writeFile(join(directory, 'probe-tsconfig.json'), JSON.stringify(config));
	await writeFile(
		join(directory, 'probe.ts'),
		`import { strict as assert } from "node:assert";
import { resolveDatabaseOptions as databaseOptions } from "#bootstrap/databaseCommands";
import { createApplication } from "#core/runtime/application";
import { createDatabaseBindings } from "#core/database/bindings";
import { DATABASE_SESSION_TOKEN } from "#core/database/tokens";
import { withMigrationDatabase as withDatabase } from "#bootstrap/databaseCommands";
import { buildApplication } from "#bootstrap/application";
import definition from "./src/app.ts";
import { seedGeneratedApp } from ${JSON.stringify(join(root, 'tests/helpers/seedGeneratedApp.ts'))};
const { migrations: { migrate, fresh, status, rollback } } = await buildApplication(definition, { root: import.meta.dir });
const withMigrationDatabase = <T>(work: (db: import("#core/database/migrations/types").MigrationDatabase) => Promise<T>, controls: { environment: Readonly<Record<string, string | undefined>> }) => withDatabase(databaseOptions(controls.environment), work, controls);
const selected = ${JSON.stringify(database.runtimeUrl)}, unexpected = "postgres://strata@127.0.0.1:1/unexpected_test";
const countSql = "SELECT COUNT(*)::int AS count FROM users";
// The demo seed boots the application, so the snapshot carries the generated app settings.
// Public starters enable MFA, whose secrets need the private keyring that .env.example omits.
const snapshot = Object.freeze({...${JSON.stringify(dotenvValues(await readFile(join(directory, '.env.example'), 'utf8')))},APP_ENV:"local",DATABASE_URL:selected,MIGRATION_DATABASE_URL:${JSON.stringify(database.url)},KMS_ENCRYPTION_KEYRING:${JSON.stringify(keyring)}});
assert.notEqual(process.cwd(),import.meta.dir);
assert.equal("driver" in databaseOptions(snapshot),false);
assert.equal(databaseOptions(snapshot).url,selected);
// Every command must read the captured snapshot; the live process points elsewhere.
process.env.DATABASE_URL=unexpected;
process.env.APP_DATABASE_URL=unexpected;
process.env.MIGRATION_DATABASE_URL=unexpected;
process.env.APP_ENV="production";
await migrate(snapshot);
await seedGeneratedApp(import.meta.dir, snapshot);
await seedGeneratedApp(import.meta.dir, snapshot);
assert.ok((await status(snapshot)).every((row) => row.status === "up"));
const runtime=createApplication({providers:[],services:createDatabaseBindings({main:databaseOptions(snapshot)})});
try {
 await runtime.start();
 await runtime.run(async scope=>{const rows=await scope.resolve(DATABASE_SESSION_TOKEN).execute({text:countSql,params:[]});assert.equal(rows[0]?.count,1);});
} finally { assert.equal((await runtime.stop()).successful,true); }
await withMigrationDatabase(async db => { const rows = await db.unsafe<{count:number}>(countSql); assert.equal(rows[0]?.count,1); }, {environment:snapshot});
await assert.rejects(() => rollback({...snapshot,APP_ENV:"production"}), /Rollback changes the database schema in the production environment; pass --force to confirm/);
await assert.rejects(() => rollback(snapshot), /Cannot roll back the account schema while it holds users/);
await fresh(snapshot);
await withMigrationDatabase(async db => { const rows = await db.unsafe<{count:number}>(countSql); assert.equal(rows[0]?.count,0); }, {environment:snapshot});
console.log("PASS generated root-anchored database snapshot");
`,
	);
	const child = Bun.spawn(
		[
			process.execPath,
			'--tsconfig-override',
			join(directory, 'probe-tsconfig.json'),
			join(directory, 'probe.ts'),
		],
		{
			cwd: parent,
			env: { ...process.env, CACHE_DRIVER: 'array' },
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);

	const [exit, stderr, stdout] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
		new Response(child.stdout).text(),
	]);

	expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
	expect(stdout).toContain('PASS generated root-anchored database snapshot');
}

test('CLI migration flags are parsed without being passed as environment arguments', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-migration-flags-'));

	directories.push(directory);
	const entry = join(directory, 'entry.ts');

	await writeFile(
		entry,
		`let selected:unknown;
export const migrations = {
  async migrate(environment:unknown){if(!environment||typeof environment!=="object")throw new Error("migrate received flags");selected=environment;},
  async fresh(environment:unknown){if(!environment||typeof environment!=="object")throw new Error("fresh received flags");selected=environment;},
  async status(){return [];},
  async rollback(){return 0;},
};
export async function boot(){return {config:{},services:{},context:{dispose:async()=>{}}};}
export default async function seed({environment}:{environment:unknown}){if(environment!==selected)throw new Error("seed received another snapshot");}`,
	);
	const { migrate, fresh } = await import('#cli/commands/migrate');

	const { commandInput } = await import('../../helpers/commandLine');

	const application = {
		root: directory,
		application: await writeFakeApplication(directory, 'entry.ts'),
		seed: entry,
	};

	await migrate(application, commandInput('migrate', ['--seed']));
	await fresh(application, commandInput('migrate:fresh', ['--seed']));
});
