#!/usr/bin/env bun

/**
 * Typecheck freshly generated apps against the PUBLISHED package layout.
 *
 * The monorepo resolves the public paths to sources, so running `tsc` inside the repo
 * cannot see a missing `exports` entry or a broken `.d.ts` path. This script packs the
 * framework, generates apps into a temp
 * directory outside the repo, installs the tarballs, and runs the app's own
 * `bun run check`. That is the only place a first-time user's experience is
 * reproduced.
 *
 * The type contracts and the model probe then reach past the public API: the contracts
 * against the package's emitted declarations, the probe against a sources copy of it.
 *
 * Run: bun scripts/verify-generated-app.ts
 *
 * The packed model probe needs a PostgreSQL server: set MIGRATION_DATABASE_URL (or
 * DATABASE_URL) to an administrator URL; each case gets its own throwaway database.
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawn } from 'bun';

import { createIsolatedPostgres } from '../tests/helpers/isolatedPostgres';
import { verifyModelPersistenceRejections } from '../tests/helpers/modelPersistenceTypeContract';

import { candidatePackage, useStrataPackage } from './candidate-packages';

const ROOT = join(import.meta.dir, '..');

const evidenceDirectory = process.env.STRATA_GENERATED_TYPEGATE_EVIDENCE_DIR;

if (evidenceDirectory) {
	await mkdir(evidenceDirectory);
}

let commandSequence = 0;

const PACKAGE_DIRS = ['packages/strata-framework'];

/** Compile public starter profiles against the TypeScript version generated apps declare. */
const CASES: Array<{ name: string; flags: string[]; installers?: string[] }> = [
	{
		name: 'react-cookie-token-redis-smtp',
		flags: [
			'--frontend=react',
			'--api-tokens',
			'--tenancy=none',
			'--cache=redis',
			'--queue=redis',
			'--mail=smtp',
			'--docker',
			'--docker-services=postgres,redis,mailpit,adminer',
		],
	},
	{
		name: 'api-token-security-extras',
		flags: ['--frontend=api', '--tenancy=none', '--scim'],
	},
	{ name: 'defaults', flags: [] },
	{ name: 'api-passkeys', flags: ['--frontend=api', '--passkeys'] },
	{ name: 'react-passkeys', flags: ['--passkeys'] },
	{
		name: 'react-rls-token-passkeys-installed',
		flags: ['--tenancy=rls', '--api-tokens'],
		installers: ['passkeys'],
	},
	{
		name: 'react-rls-installed',
		flags: ['--frontend=react', '--tenancy=rls'],
		installers: ['api-tokens', 'oidc', 'saml', 'scim'],
	},
	{
		name: 'api-rls-token',
		flags: ['--frontend', 'api', '--tenancy', 'rls'],
	},
	{
		name: 'react-rls-cookie',
		flags: ['--frontend', 'react', '--tenancy', 'rls'],
	},
	{
		name: 'react-rls-cookie-all-extras',
		flags: [
			'--frontend',
			'react',
			'--api-tokens',
			'--tenancy',
			'rls',
			'--scim',
			'--metrics',
			'--oauth-github',
			'--oidc',
			'--billing',
			'--webhooks',
		],
	},
	{
		name: 'api-token',
		flags: ['--frontend', 'api'],
	},
	{
		name: 'api-token-redis',
		flags: ['--frontend=api', '--queue=redis', '--cache=redis'],
	},
	{
		name: 'react-rls-cookie-token',
		flags: ['--frontend', 'react', '--tenancy', 'rls', '--api-tokens'],
	},
];

async function run(
	command: string[],
	cwd: string,
	env?: Record<string, string>,
): Promise<{ exitCode: number; output: string }> {
	const proc = spawn(command, {
		cwd,
		env: { ...process.env, ...env },
		stdout: 'pipe',
		stderr: 'pipe',
	});

	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	const result = { exitCode, output: `${stdout}${stderr}` };

	if (evidenceDirectory) {
		await writeFile(
			join(evidenceDirectory, `command-${++commandSequence}.json`),
			JSON.stringify({ command, cwd, ...result }, null, 2),
		);
	}

	return result;
}

async function packPackages(destination: string): Promise<Record<string, string>> {
	const tarballs: Record<string, string> = {};

	for (const dir of PACKAGE_DIRS) {
		const manifest = JSON.parse(await readFile(join(ROOT, dir, 'package.json'), 'utf8')) as {
			name: string;
		};

		const packed = await run(
			['npm', 'pack', '--silent', '--pack-destination', destination],
			join(ROOT, dir),
		);

		if (packed.exitCode !== 0) {
			throw new Error(`npm pack failed for ${dir}:\n${packed.output}`);
		}

		const file = packed.output.trim().split('\n').filter(Boolean).at(-1);

		if (!file) {
			throw new Error(`npm pack produced no tarball for ${dir}`);
		}

		tarballs[manifest.name] = join(destination, file);
	}

	if (evidenceDirectory) {
		const archives = await Promise.all(
			Object.entries(tarballs).map(async ([name, path]) => ({
				name,
				path,
				sha256: createHash('sha256')
					.update(await readFile(path))
					.digest('hex'),
			})),
		);

		await writeFile(join(evidenceDirectory, 'archives.json'), JSON.stringify(archives, null, 2));
	}

	return tarballs;
}

/** Point the generated app at the packed tarballs instead of the registry. */
async function useTarballs(appDir: string, tarballs: Record<string, string>): Promise<void> {
	const path = join(appDir, 'package.json');

	const manifest = JSON.parse(await readFile(path, 'utf8')) as {
		dependencies?: Record<string, string>;
		overrides?: Record<string, string>;
	};

	for (const [name, tarball] of Object.entries(tarballs)) {
		if (manifest.dependencies?.[name]) {
			manifest.dependencies[name] = `file:${tarball}`;
		} else {
			// What the listed packages depend on comes from this checkout too.
			manifest.overrides = { ...manifest.overrides, [name]: `file:${tarball}` };
		}
	}

	await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

// Generated apps declare TypeScript 7.1.2 as their minimum (GENERATED_DEPENDENCY_VERSIONS); the
// gate typechecks every case with exactly that compiler.
const TYPESCRIPT_VERSION = '7.1.2';

// Narrow local acceptance runs keep the default published-package matrix intact.
const selectedCase = process.argv.find((arg) => arg.startsWith('--case='))?.slice(7);

if (selectedCase && !CASES.some(({ name }) => name === selectedCase)) {
	throw new Error(`Unknown generated app case: ${selectedCase}`);
}

const cases = selectedCase ? CASES.filter(({ name }) => name === selectedCase) : CASES;

/** Pin the generated app to TYPESCRIPT_VERSION, run the published scaffolds once and typecheck. */
async function typecheckApp(testCase: (typeof CASES)[number], appDir: string): Promise<void> {
	const manifestPath = join(appDir, 'package.json');

	const manifest = await Bun.file(manifestPath).json();

	manifest.devDependencies = { ...manifest.devDependencies, typescript: TYPESCRIPT_VERSION };
	await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

	const installed = await run(['bun', 'install'], appDir);

	if (installed.exitCode !== 0) {
		failures.push(
			`${testCase.name} (TS ${TYPESCRIPT_VERSION}): bun install failed\n${installed.output}`,
		);

		return;
	}

	const compilerManifestPath = join(appDir, 'node_modules/typescript/package.json');

	const compilerManifest = await Bun.file(compilerManifestPath).json();

	if (compilerManifest.version !== TYPESCRIPT_VERSION) {
		failures.push(
			`${testCase.name}: expected TypeScript ${TYPESCRIPT_VERSION}, installed ${compilerManifest.version}`,
		);

		return;
	}

	if (evidenceDirectory) {
		const inputDirectory = join(evidenceDirectory, `${testCase.name}-ts-${TYPESCRIPT_VERSION}`);

		await mkdir(inputDirectory);
		for (const file of ['package.json', 'bun.lock', 'tsconfig.json']) {
			await writeFile(join(inputDirectory, file), await readFile(join(appDir, file)));
		}

		await writeFile(
			join(inputDirectory, 'compiler-package.json'),
			await readFile(compilerManifestPath),
		);
	}

	for (const name of testCase.installers ?? []) {
		const result = await run(['bun', 'x', '--no-install', 'strata', 'install', name], appDir);

		if (result.exitCode !== 0) {
			failures.push(`${testCase.name}: strata install ${name} failed\n${result.output}`);
		}
	}

	for (const [command, ...args] of [
		['make:model', 'AuthoringProbe'],
		['make:controller', 'AuthoringProbeController'],
		['make:request', 'StoreAuthoringProbeRequest'],
		['make:policy', 'AuthoringProbePolicy'],
		['make:migration', 'schema_contract_probe'],
		['make:factory', 'AuthoringProbe'],
		['make:job', 'AuthoringProbeJob'],
		['make:listener', 'AuthoringProbeCreated', '--event', 'authoring-probes.created'],
		['make:view', 'authoring-probe/index'],
		['make:module', 'scaffold-product'],
		['make:middleware', 'Trace'],
		['make:event', 'OrderPlaced'],
		['make:listener', 'SendReceipt', '--event=order.placed', '--durable'],
		['make:notification', 'OrderShipped'],
		['make:mail', 'Invoice'],
		['make:seeder', 'Product'],
		['make:provider', 'Catalog'],
		['make:command', 'RefreshCatalog'],
		['make:task', 'RefreshCatalog'],
		['make:resource', 'Order'],
		['make:test', 'Orders'],
		['make:test', 'Pricing', '--unit'],
		['make:rule', 'Reference'],
		['make:exception', 'Unavailable'],
		['make:observer', 'Stock'],
		['make:model', 'Shop/Order', '-mfsc', '--resource'],
		['make:controller', 'Shop/OrderInventoryController', '--resource', '--model', 'Shop/Order'],
		['make:controller', 'ProductsController', '--resource'],
	] as const) {
		const scaffold = await run(['bun', 'x', '--no-install', 'strata', command, ...args], appDir);

		const settings = await Bun.file(join(appDir, 'src/app.ts')).text();

		const tenantModule = command === 'make:module' && /tenancy:\s*"rls"/.test(settings);

		const frontend = /frontend:\s*"react"/.test(settings) ? 'react' : 'api';

		if (command === 'make:view' && frontend === 'api') {
			const page = join(appDir, 'resources/js/pages/authoring-probe/index.tsx');

			if (
				scaffold.exitCode === 0 ||
				!scaffold.output.includes('the application does not use views') ||
				(await Bun.file(page).exists())
			) {
				failures.push(`${testCase.name}: API app accepted make:view`);
			}
		} else if (tenantModule) {
			const migrations = join(appDir, 'src/db/migrations');

			const matches = await Array.fromAsync(
				new Bun.Glob('*_create_scaffold_product.ts').scan(migrations),
			);

			const migration =
				matches.length === 1 && matches[0]
					? await Bun.file(join(migrations, matches[0])).text()
					: '';

			if (
				scaffold.exitCode !== 0 ||
				!migration.includes('schema.enableTenantRls("module_scaffold_product")') ||
				!migration.includes('.defaultRaw("app_current_tenant_id()")')
			) {
				failures.push(
					`${testCase.name}: inferred tenant CRUD requires one scoped migration and a tenant default\n${scaffold.output}`,
				);
			}
		} else if (scaffold.exitCode !== 0) {
			failures.push(
				`${testCase.name}: published CLI ${command} scaffold failed\n${scaffold.output}`,
			);
		}
	}

	// Nothing generated or scaffolded names the packages behind the framework.
	for await (const file of new Bun.Glob('**/*').scan({ cwd: appDir, dot: true })) {
		// The script's own type contracts and the manifest's overrides are not the application.
		if (
			file.startsWith('node_modules/') ||
			/\.contract\.ts$|^(bun\.lock|package\.json)$/.test(file)
		) {
			continue;
		}

		if (/@getstrata\/(core|bootstrap)\b/.test(await Bun.file(join(appDir, file)).text())) {
			failures.push(`${testCase.name}: ${file} names a package behind @getstrata/framework`);
		}
	}

	const clean = await run(
		['bun', 'x', '--no-install', 'tsc', '-p', 'tsconfig.generated.json'],
		appDir,
	);

	if (clean.exitCode !== 0) {
		failures.push(
			`${testCase.name} (TS ${TYPESCRIPT_VERSION}): generated app has unused declarations\n${clean.output}`,
		);
	}

	const checked = await withInternalDeclarations(appDir, () =>
		run(['bun', 'run', 'check'], appDir),
	);

	if (checked.exitCode === 0) {
		if (testCase === CASES[0] || selectedCase) {
			try {
				await withInternalDeclarations(appDir, () => verifyModelPersistenceRejections(appDir));
				console.log(`ok   model/table type rejection contracts (TS ${TYPESCRIPT_VERSION})`);
			} catch (error) {
				failures.push(
					`${testCase.name} (TS ${TYPESCRIPT_VERSION}): model/table type rejection contracts failed\n${error}`,
				);
			}
		}

		console.log(`ok   ${testCase.name} (TS ${TYPESCRIPT_VERSION})`);

		return;
	}

	failures.push(
		`${testCase.name} (TS ${TYPESCRIPT_VERSION}): bun run check failed\n${checked.output}`,
	);
	console.log(`FAIL ${testCase.name} (TS ${TYPESCRIPT_VERSION})`);
}

/** Typecheck with the internal paths mapped to the installed package's declarations. */
async function withInternalDeclarations<T>(appDir: string, action: () => Promise<T>): Promise<T> {
	const path = join(appDir, 'tsconfig.json');

	const original = await readFile(path, 'utf8');

	const config = JSON.parse(original);

	const declarations = './node_modules/@getstrata/framework/dist/types/src';

	config.compilerOptions.paths = {
		...config.compilerOptions.paths,
		'#core/*': [`${declarations}/core/*`],
		'#bootstrap/*': [`${declarations}/bootstrap/*`],
	};
	await writeFile(path, JSON.stringify(config));

	try {
		return await action();
	} finally {
		// Bun would resolve the paths at runtime too, onto declaration files.
		await writeFile(path, original);
	}
}

/** Swap the installed framework for its sources copy, which resolves the internal paths. */
async function useSources(appDir: string, destination: string): Promise<void> {
	const path = join(appDir, 'package.json');

	const manifest = await Bun.file(path).json();

	// Its own directory: both tarballs have the package's file name.
	const sources = await mkdtemp(join(destination, 'sources-'));

	useStrataPackage(manifest, await candidatePackage('sources', sources), 'sources');
	await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);

	const installed = await run(['bun', 'install'], appDir);

	if (installed.exitCode !== 0) {
		throw new Error(`Installing the framework sources failed:\n${installed.output}`);
	}
}

const workspace = await mkdtemp(join(tmpdir(), 'strata-verify-'));

const failures: string[] = [];

try {
	// The generated source is bundled into dist/cli.js. A standalone invocation
	// must validate the current generator rather than a previous successful build.
	if (!process.argv.includes('--built')) {
		const built = await run(['bun', 'run', 'build:packages'], ROOT);

		if (built.exitCode !== 0) {
			throw new Error(`Starter build failed:\n${built.output}`);
		}
	}

	const tarballs = await packPackages(workspace);

	const starterCli = join(ROOT, 'packages/create-strata/dist/cli.js');

	for (const testCase of cases) {
		const generated = await run(
			['bun', starterCli, testCase.name, '--yes', ...testCase.flags],
			workspace,
		);

		if (generated.exitCode !== 0) {
			failures.push(`${testCase.name}: generate failed\n${generated.output}`);
			continue;
		}

		const appDir = join(workspace, testCase.name);

		await useTarballs(appDir, tarballs);
		await writeFile(
			join(appDir, 'tsconfig.generated.json'),
			JSON.stringify(
				{
					extends: './tsconfig.json',
					compilerOptions: { noUnusedLocals: true, noUnusedParameters: true },
					// Type-contract probes below intentionally contain unused declarations.
					exclude: ['src/*.contract.ts'],
				},
				null,
				2,
			),
		);
		// Exercise the emitted public DI declarations, including rejected mismatches,
		// outside the monorepo's source-path aliases on every supported compiler.
		// Every emitted driver consumes the same explicit selected-session SQL surface.
		await writeFile(
			join(appDir, 'src/database-query.contract.ts'),
			`import type { DatabaseSession, SqlStatement } from "#core/database/session";
export async function queryContract(database: DatabaseSession): Promise<void> {
  const statement: SqlStatement = { text: "SELECT 1 AS value WHERE 1 = ?", params: [1] };
  const rows: readonly {value: number}[] = await database.execute<{value: number}>(statement);
  const value: number | undefined = rows[0]?.value;
  void value;
  // @ts-expect-error Typed SQL results remain readonly.
  const mutableRows: Array<{value: number}> = rows;
  void mutableRows;
  // @ts-expect-error SQL results retain their declared row shape.
  rows[0]?.missing;
  // @ts-expect-error Selected sessions are never callable/tagged SQL proxies.
  database\`SELECT 1 AS value\`;
  // @ts-expect-error Selected sessions expose no unsafe/global routing facade.
  database.unsafe("SELECT 1 AS value");
  // @ts-expect-error SQL execution requires an explicit statement object.
  database.execute("SELECT 1 AS value");
  // @ts-expect-error Parameter binding is explicit, including the empty array.
  database.execute({ text: "SELECT 1 AS value" });
}
`,
		);
		await writeFile(
			join(appDir, 'src/after-commit.contract.ts'),
			`import type { DatabaseSession, TransactionSession } from "#core/database/session";
export function commitContract(database: DatabaseSession, transaction: TransactionSession): void {
  const registered: void = transaction.afterCommit(() => {});
  transaction.afterCommit(async () => {});
  void registered;
  // @ts-expect-error Commit callbacks must not require arguments.
  transaction.afterCommit((request: Request) => {});
  // @ts-expect-error Commit callbacks return void, not a deferred response.
  transaction.afterCommit(() => new Response());
  // @ts-expect-error The root execution session cannot register a transaction callback.
  database.afterCommit(() => {});
}
`,
		);
		await writeFile(
			join(appDir, 'src/service-token.contract.ts'),
			await readFile(join(ROOT, 'tests/types/serviceTokens.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/core-leaf-surfaces.contract.ts'),
			await readFile(join(ROOT, 'tests/types/coreLeafSurfaces.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/model-results.contract.ts'),
			await readFile(join(ROOT, 'tests/types/modelResults.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/async-write-casts.contract.ts'),
			await readFile(join(ROOT, 'tests/types/asyncWriteCasts.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/model-definition.contract.ts'),
			await readFile(join(ROOT, 'tests/types/modelDefinition.contract.ts'), 'utf8'),
		);
		await writeFile(
			join(appDir, 'src/model-persistence.contract.ts'),
			await readFile(join(ROOT, 'tests/types/modelPersistence.contract.ts'), 'utf8'),
		);
		await writeFile(
			join(appDir, 'src/transaction-acquisition.contract.ts'),
			await readFile(join(ROOT, 'tests/types/transactionAcquisition.contract.ts'), 'utf8'),
		);
		await writeFile(
			join(appDir, 'src/public-ownership.contract.ts'),
			await readFile(join(ROOT, 'tests/types/publicOwnership.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/define-app.contract.ts'),
			await readFile(join(ROOT, 'tests/types/defineApp.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/native-http.contract.ts'),
			await readFile(join(ROOT, 'tests/types/nativeHttp.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/infrastructure-discovery.contract.ts'),
			await readFile(join(ROOT, 'tests/types/infrastructureDiscovery.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/model-inputs.contract.ts'),
			await readFile(join(ROOT, 'tests/types/modelInputs.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/tracing.contract.ts'),
			await readFile(join(ROOT, 'tests/types/tracing.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/scheduler.contract.ts'),
			await readFile(join(ROOT, 'tests/types/scheduler.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/quota-policy.contract.ts'),
			await readFile(join(ROOT, 'tests/types/quotaPolicy.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/row-locks.contract.ts'),
			await readFile(join(ROOT, 'tests/types/rowLocks.contract.ts'), 'utf8'),
		);

		await writeFile(
			join(appDir, 'src/conditionalWrites.contract.ts'),
			await readFile(join(ROOT, 'tests/types/conditionalWrites.contract.ts'), 'utf8'),
		);
		await writeFile(
			join(appDir, 'src/schema-big-id.contract.ts'),
			await readFile(join(ROOT, 'tests/types/schemaBigId.contract.ts'), 'utf8'),
		);
		await writeFile(
			join(appDir, 'src/default-subpath-exports.contract.ts'),
			await readFile(join(ROOT, 'tests/types/defaultSubpathExports.contract.ts'), 'utf8'),
		);
		await writeFile(
			join(appDir, 'src/class-model-authoring.contract.ts'),
			await readFile(join(ROOT, 'tests/types/classModelAuthoring.contract.ts'), 'utf8'),
		);
		await typecheckApp(testCase, appDir);

		await useSources(appDir, workspace);

		const probeDatabase = await createIsolatedPostgres('generated_app_probe');

		const modelRuntime = await run(
			[
				'bun',
				'-e',
				`
      await import("./src/default-subpath-exports.contract.ts");
      const publicApplication = await import("@getstrata/framework/application");
      const services = await import("@getstrata/framework/services");
      const publicModels = await import("@getstrata/framework/model");
      const composition = await import("#bootstrap/application");
      const { StockObserver, StockObserverService } = await import("./src/observers/StockObserver.ts");
      if (StockObserverService.token !== StockObserver || typeof StockObserverService.value.created !== "function") throw new Error("Broken observer registration");
      const { defineAuth } = await import("#bootstrap/auth/accounts");
      const { testEnvironment } = await import("#bootstrap/testDatabase");
      if (!defineAuth({guards:["api"]}).token || testEnvironment({}, {rls:true}) !== undefined) throw new Error("Broken bootstrap conventions");
      for (const key of ["defineApplication", "bootApplication"]) {
        if (!composition[key] || publicApplication[key] !== composition[key]) throw new Error("Application import identity differs: " + key);
      }
      const { BILLING_TOKEN } = await import("#bootstrap/applicationTokens");
      if (!BILLING_TOKEN || services.BILLING_TOKEN !== BILLING_TOKEN) throw new Error("Service token import identity differs");
      const models = await import("#core/database/model");
      if (publicModels.defineModel !== models.defineModel) throw new Error("Model definition factories differ");
      if (publicModels.field !== models.field) throw new Error("Typed model field import identity differs");
      const { createApplication } = await import("#core/runtime/application");
      const { defineEventListener } = await import("#bootstrap/listeners");
      const received = [];
      const listenerRoot = await (await import("node:fs/promises")).mkdtemp((await import("node:os")).tmpdir() + "/strata-probe-");
      const listenerApp = composition.defineApplication({ name: "probe", register: {
        models: [], policies: [], jobs: [], providers: [], modules: [], schedule: [],
        listeners: [defineEventListener("packed.probe", payload => received.push(payload))],
      } });
      const booted = await composition.bootApplication(listenerApp, { root: listenerRoot, environment: {
        APP_ENV: "test", DATABASE_URL: process.env.PROBE_DATABASE_URL,
      } });
      const { EVENTS_TOKEN } = await import("#core/contracts/serviceTokens");
      let eventBus;
      await booted.application.run({ kind: "command", actor: { kind: "system", policy: "generated.listener-proof" } },
        scope => { eventBus = scope.resolve(EVENTS_TOKEN); });
      try {
        await eventBus.dispatch("packed.probe", "active");
      } finally {
        const listenerStop = await booted.application.stop();
        if (!listenerStop.successful) throw new Error("Packed listener cleanup failed");
      }
      await eventBus.dispatch("packed.probe", "stopped");
      if (JSON.stringify(received) !== '["active"]') throw new Error("Packed listener subscription lifetime differs");
      const { createDatabaseBindings } = await import("#core/database/bindings");
      const { DATABASE_SESSION_TOKEN } = await import("#core/database/tokens");
      const { AuthoringProbe } = await import("./src/models/AuthoringProbe.ts");
      const userModels = (await Bun.file("./src/models/User.ts").exists()) ? [(await import("./src/models/User.ts")).User] : [];
      class PackedCategory extends models.defineModel({
        table:"packed_categories",fields:{id:models.field.number(),name:models.field.string()},
      }) {
        static $fillable=["name"];
        static $timestamps=false;
        entries() { return this.hasMany(() => PackedEntry, "category_id"); }
      }
      class PackedEntry extends models.defineModel({
        table:"packed_entries",fields:{id:models.field.number(),category_id:models.field.number(),body:models.field.string()},
      }) {
        static $fillable=["category_id","body"];
        static $timestamps=false;
        upperBody() { return this.get("body").toUpperCase(); }
        category() { return this.belongsTo(PackedCategory,"category_id"); }
      }
      // The neutral definitions bind in a real owned app on a throwaway PostgreSQL database.
      const application = createApplication({providers:[],services:createDatabaseBindings({
        default:"main",connections:{main:{url:process.env.PROBE_DATABASE_URL}},models:[...userModels,AuthoringProbe,PackedCategory,PackedEntry],
      })});
      const probeFailures = [];
      try {
        await application.start();
        await application.run({kind:"command",actor:{kind:"system",policy:"generated.model-startup-proof"}},async scope=>{
          const selected=scope.resolve(DATABASE_SESSION_TOKEN);
          const rows=await selected.execute({text:"SELECT 1 AS value",params:[]});
          if (rows[0]?.value !== 1) throw new Error("Owned PostgreSQL startup query failed");
          const bound=selected.model(AuthoringProbe);
          const entity=bound.newRecord({id:1});
          if (Object.getPrototypeOf(entity) !== AuthoringProbe.prototype || !(entity instanceof AuthoringProbe) || !(entity instanceof models.Model)) throw new Error("Generated model binding/constructor identity differs");
          if (models.modelTable(AuthoringProbe).name !== "authoring_probes") throw new Error("Packed model table declaration differs");
          await selected.execute({text:"CREATE TABLE packed_categories(id SERIAL PRIMARY KEY,name TEXT NOT NULL)",params:[]});
          await selected.execute({text:"CREATE TABLE packed_entries(id SERIAL PRIMARY KEY,category_id INTEGER NOT NULL,body TEXT NOT NULL)",params:[]});
          const category=await selected.model(PackedCategory).create({name:"packed"});
          const entry=await selected.model(PackedEntry).create({category_id:category.id,body:"authoring proof"});
          if (!(entry instanceof PackedEntry) || entry.upperBody() !== "AUTHORING PROOF") throw new Error("Packed class methods were not hydrated");
          if ((await entry.category().first())?.get("name") !== "packed") throw new Error("Packed belongsTo class relationship failed");
          await models.DB.run(selected, async () => {
            const found=await PackedEntry.findOrFail(entry.id);
            if (!(found instanceof PackedEntry) || found.upperBody() !== "AUTHORING PROOF") throw new Error("Static model hydration differs");
            await models.DB.transaction(async tx => {
              await PackedEntry.create({category_id:category.id,body:"temporary"});
              if (await PackedEntry.count() !== 2) throw new Error("Static model transaction visibility differs");
              tx.requestRollback();
            });
            if (await PackedEntry.count() !== 1) throw new Error("Static model rollback failed");
          });
          const related=await category.entries().get();
          if (related.length !== 1 || !(related[0] instanceof PackedEntry) || related[0].upperBody() !== "AUTHORING PROOF") throw new Error("Packed hasMany class relationship failed");
          if (!((await selected.model(PackedEntry).with("category").findOrFail(entry.id)).loaded("category") instanceof PackedCategory)) throw new Error("Packed eager class relationship failed");
        });
      } catch (error) {
        probeFailures.push(error);
      }
      try {
        const stopped=await application.stop({reason:"model startup proof complete"});
        if (!stopped.successful) throw new Error("Owned model startup cleanup failed", {cause:stopped});
      } catch (error) {
        probeFailures.push(error);
      }
      if (probeFailures.length === 1) throw probeFailures[0];
      if (probeFailures.length > 1) throw new AggregateError(probeFailures, "Owned model startup and cleanup failed", {cause:probeFailures[0]});
    `,
			],
			appDir,
			{ PROBE_DATABASE_URL: probeDatabase.url },
		).finally(() => probeDatabase.drop());

		if (modelRuntime.exitCode !== 0) {
			failures.push(`${testCase.name}: packed model startup failed\n${modelRuntime.output}`);
		}
	}
} finally {
	if (evidenceDirectory) {
		await writeFile(join(evidenceDirectory, 'workspace.txt'), `${workspace}\n`);
		console.log(`Retained generated gate workspace: ${workspace}`);
	} else {
		await rm(workspace, { recursive: true, force: true });
	}
}

if (failures.length > 0) {
	console.error(`\nGenerated apps must typecheck against published packages:\n`);
	console.error(failures.join('\n\n'));
	process.exit(1);
}

console.log(
	`\nGenerated app typecheck gate passed (${cases.length} layer combinations, TypeScript ${TYPESCRIPT_VERSION}).`,
);
