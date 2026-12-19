import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';

const dirs: string[] = [];

function useFixtureImports(source: string, imports: Record<string, string>): string {
	for (const [specifier, target] of Object.entries(imports)) {
		const replacement = JSON.stringify(target);

		source = source
			.replaceAll(JSON.stringify(specifier), replacement)
			.replaceAll(`'${specifier}'`, replacement);
	}

	return source;
}

afterEach(async () => {
	for (const dir of dirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

test('postgres runtime resolution never provisions production/staging', async () => {
	const parent = await mkdtemp(join(tmpdir(), 'strata-runtime-db-'));

	dirs.push(parent);
	const dir = join(parent, 'app');

	generateProject({
		projectName: 'runtime',
		targetDir: dir,
		layers: layersFromFlags(parseCreateStrataArgs(['runtime', '--yes'])),
		templateRoot: resolveTemplateRoot(),
	});
	const createApp = await readFile(join(dir, 'src/bootstrap/createApp.ts'), 'utf8');

	expect(createApp).toContain('ensureDatabase: ensureAppDatabase');
	expect(createApp).toContain('defineApp({');
	// Which schema commands provision roles: tests/unit/bootstrap/migrationCommands.test.ts.
	const probeDirectory = join(dir, 'src/bootstrap');

	const appEnv = join(import.meta.dir, '../../../src/core/runtime/appEnv.ts');

	const generatedImports = {
		'@getstrata/bootstrap/databaseCommands': './databaseCommands.ts',
		'@getstrata/core/runtime/appEnv': appEnv,
	};

	const helper = useFixtureImports(
		await readFile(join(dir, 'src/bootstrap/ensureDatabase.ts'), 'utf8'),
		generatedImports,
	);

	const packaged = useFixtureImports(
		await readFile(join(import.meta.dir, '../../../src/bootstrap/databaseCommands.ts'), 'utf8'),
		{
			'@getstrata/core/runtime/appEnv': appEnv,
			'@getstrata/core/config/envSchema': join(
				import.meta.dir,
				'../../../src/core/config/envSchema.ts',
			),
			'@getstrata/core/database/dialect': join(
				import.meta.dir,
				'../../../src/core/database/dialect.ts',
			),
			'@getstrata/core/tenant/enableTenantRls': './fake.ts',
			'./postgresOperationsRole.ts': './operations.ts',
			'./credentialPlaceholders': join(
				import.meta.dir,
				'../../../src/bootstrap/credentialPlaceholders.ts',
			),
		},
	);

	const provisioning = useFixtureImports(
		await readFile(join(import.meta.dir, '../../../src/bootstrap/databaseProvisioning.ts'), 'utf8'),
		{
			'@getstrata/core/runtime/appEnv': appEnv,
			'@getstrata/core/tenant/enableTenantRls': './fake.ts',
			'./postgresOperationsRole': './operations.ts',
		},
	);

	await Bun.write(join(probeDirectory, 'databaseCommands.ts'), packaged);
	await Bun.write(join(probeDirectory, 'databaseProvisioning.ts'), provisioning);
	await Bun.write(
		join(probeDirectory, 'operations.ts'),
		`export const resolveLocalOperationsRole=()=>undefined;
export const ensureLocalPostgresOperationsRole=()=>{throw new Error("Unexpected operations provisioning");};
export const postgresOperationsRoleSql=()=>"";`,
	);
	const databaseSource = useFixtureImports(
		await readFile(join(dir, 'src/bootstrap/database.ts'), 'utf8'),
		generatedImports,
	);

	await Bun.write(join(probeDirectory, 'database.ts'), databaseSource);

	await Bun.write(join(probeDirectory, 'helper.ts'), helper);
	await Bun.write(
		join(probeDirectory, 'fake.ts'),
		`export const POSTGRES_APP_ROLE="strata_app";
export const POSTGRES_APP_ROLE_PASSWORD="dev-strata-app-change-me";
export const calls: unknown[]=[];
export async function ensurePostgresDatabaseAndAppRole(options:unknown){calls.push(options);}
export const postgresUrlUsername=(url:string)=>url ? new URL(url).username || null : null;
export const quoteSqlIdentifier=(identifier:string)=>JSON.stringify(identifier);
export const assertPostgresApplicationDatabase=(name:string)=>name;
export const postgresDatabaseNameFromUrl=(url:string)=>new URL(url).pathname.slice(1);
const unused=()=>{throw new Error("Runtime provisioning must not open a migration connection.");};
export {unused as grantPostgresAppRolePrivileges,unused as openPostgresAdminConnection,unused as resolvePostgresAdminUrl};`,
	);
	await Bun.write(
		join(probeDirectory, 'probe.ts'),
		`import {strict as assert} from "node:assert";
import {ensureAppDatabase} from "./helper.ts";
import {calls} from "./fake.ts";
import config from "../config/app.ts";
assert.equal(config.tenancy, "none");
assert.equal(await ensureAppDatabase({provision:false,environment:{APP_ENV:"local"}}),config.defaults.DATABASE_URL);
assert.equal(calls.length,0);
delete process.env.NODE_ENV;
const url="postgresql://runtime:secret@localhost/existing";
for (const mode of ["production","staging"]) {
  process.env.APP_ENV=mode; delete process.env.MIGRATION_DATABASE_URL; delete process.env.STRATA_APP_PASSWORD;
  process.env.DATABASE_URL=url; delete process.env.APP_DATABASE_URL;
  assert.equal(await ensureAppDatabase(),url); assert.equal(calls.length,0);
  process.env.APP_DATABASE_URL=url.replace("existing","override");
  assert.equal(await ensureAppDatabase({provision:false}),process.env.APP_DATABASE_URL);
  assert.equal(process.env.DATABASE_URL,url); assert.equal(calls.length,0);
  delete process.env.APP_DATABASE_URL; delete process.env.DATABASE_URL;
  await assert.rejects(()=>ensureAppDatabase(),/required in production/);
  process.env.DATABASE_URL=url;
  await assert.rejects(()=>ensureAppDatabase({provision:true}),/MIGRATION_DATABASE_URL/);
  process.env.MIGRATION_DATABASE_URL=url;
  await assert.rejects(()=>ensureAppDatabase({provision:true}),/STRATA_APP_PASSWORD/);
  process.env.STRATA_APP_PASSWORD="dev-strata-app-change-me";
  await assert.rejects(()=>ensureAppDatabase({provision:true}),/STRATA_APP_PASSWORD/);
  process.env.STRATA_APP_PASSWORD="explicit-private-provisioning-password";
  await assert.rejects(()=>ensureAppDatabase({provision:true}),/distinct from the migration login/);
  process.env.MIGRATION_DATABASE_URL=url.replace("runtime:","owner:");
  await ensureAppDatabase({provision:true}); assert.equal(calls.length,1); calls.length=0;
}
const captured=Object.freeze({APP_ENV:"local",DATABASE_URL:url});
process.env.DATABASE_URL=url.replace("existing","changed_after_capture");
assert.equal(await ensureAppDatabase({provision:false,environment:captured}),url);
assert.equal(process.env.DATABASE_URL,url.replace("existing","changed_after_capture"));
process.env.APP_ENV="local"; delete process.env.APP_DATABASE_URL; process.env.DATABASE_URL=url;
await ensureAppDatabase(); assert.equal(calls.length,0);
await ensureAppDatabase({provision:true}); assert.ok(calls.length>0);`,
	);
	// A release candidate must exercise the local sources even before publication.
	const child = Bun.spawn(['bun', '--no-install', join(probeDirectory, 'probe.ts')], {
		cwd: dir,
		stdout: 'pipe',
		timeout: 10000,
		killSignal: 'SIGKILL',
		stderr: 'pipe',
	});

	const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

	expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
});
