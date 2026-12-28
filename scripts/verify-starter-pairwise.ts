/**
 * The one matrix of generated applications, each on the packed framework: the public profiles,
 * the constrained pairwise profiles with their fixed combinations, and the applications that add
 * capabilities with `strata install`. Every profile typechecks with the declared minimum
 * TypeScript and no unused declaration, migrates, boots, answers over HTTP and runs its tests.
 * The public profiles also run every `make:*` command first.
 *
 * Run after `bun run build:packages`: bun scripts/verify-starter-pairwise.ts [--compile-only]
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CAPABILITIES } from '#cli/capabilities';

import { authLabel, decide } from '../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../packages/create-strata/src/flags.ts';
import { generateProject, resolveTemplateRoot } from '../packages/create-strata/src/generate';
import { createBunSqlPool } from '../src/core/database/postgresNative';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { starterInstallIdentity } from '../tests/helpers/starterInstallIdentity';
import { starterJourneyProfiles } from '../tests/helpers/starterJourneyProfiles';
import {
	createStarterPairwiseDatabase,
	starterLocalFixtureUrl,
} from '../tests/helpers/starterPairwiseDatabase';
import {
	createStarterPairwiseInventory,
	starterInstallProfiles,
} from '../tests/helpers/starterPairwiseProfiles';

import { candidatePackage, useStrataPackage } from './candidate-packages';
import { installerEnvironment } from './installer-environment';
import { StarterQualificationRoot } from './starter-qualification-root';

const inventory = createStarterPairwiseInventory();

const publicProfiles = starterJourneyProfiles.map(({ name, frontend, workspaces, auth }) => {
	const flags = parseFlags([
		name,
		'--yes',
		`--frontend=${frontend}`,
		...(workspaces ? ['--workspaces'] : []),
		...(auth === 'cookie-token' ? ['--api-tokens'] : []),
	]);

	assert.equal(authLabel(decide(flags)), auth);

	return { name: `public-${name}`, flags };
});

assert.equal(publicProfiles.length, 6);
const profiles = [...publicProfiles, ...inventory.profiles, ...starterInstallProfiles];

const SCAFFOLDS: readonly (readonly string[])[] = [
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
	['make:language', 'de'],
	['make:resource', 'Order'],
	['make:resource', 'Shop/Widget', '--crud'],
	['make:test', 'Orders'],
	['make:test', 'Pricing', '--unit'],
	['make:rule', 'Reference'],
	['make:exception', 'Unavailable'],
	['make:observer', 'AuthoringProbe'],
	['make:model', 'Shop/Order', '-mfs'],
	['make:model', 'StockItem', '-mfs', '--key-type=string', '--primary-key=sku'],
	['make:controller', 'ProductsController', '--resource'],
];

const root = await mkdtemp(join(tmpdir(), 'strata-pairwise-'));

const rootOwner = new StarterQualificationRoot(root);

const compileOnly = process.argv.includes('--compile-only');

const records: Array<{ name: string; stages: Record<string, string>; error?: string }> = [];

const runtimeEnv = installerEnvironment();

const children = new Set<ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>>();

let stopping = false;

let unresolvedChild = false;

const terminate = () => {
	stopping = true;
	process.exitCode = 143;
	for (const child of children) {
		child.kill('SIGTERM');
	}
};

process.once('SIGTERM', terminate);
process.once('SIGINT', terminate);
// Application config is constructed separately; never inherit ambient database/provider configuration.
async function joinWorkers(workers: Promise<void>[]) {
	const results = await Promise.allSettled(workers);

	const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));

	if (errors.length) {
		throw new AggregateError(errors, 'Profile workers failed after all workers settled');
	}
}

async function run(
	args: string[],
	cwd: string,
	env: Record<string, string | undefined> = runtimeEnv,
) {
	assert.ok(!stopping, 'Profile qualification interrupted');
	const child = Bun.spawn(args, {
		cwd,
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 90000,
		killSignal: 'SIGKILL',
	});

	children.add(child);
	const results = await Promise.allSettled([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	] as const);

	const [terminal, out, err] = results;

	if (terminal.status === 'fulfilled') {
		children.delete(child);
	} else {
		unresolvedChild = true;
		child.kill('SIGTERM');
	}

	const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));

	if (errors.length) {
		throw new AggregateError(errors, 'Profile command observation failed');
	}

	assert.ok(terminal.status === 'fulfilled');
	const stdout = out.status === 'fulfilled' ? out.value : '';

	const stderr = err.status === 'fulfilled' ? err.value : '';

	assert.equal(terminal.value, 0, `${args.slice(0, 3).join(' ')}: ${stdout}\n${stderr}`);

	return stdout + stderr;
}

async function strata(app: string, args: readonly string[]) {
	return run([process.execPath, 'x', '--no-install', 'strata', ...args], app);
}

/** Every `make:*` command writes its files; an application without pages refuses `make:view`. */
async function scaffold(app: string, react: boolean): Promise<void> {
	for (const args of SCAFFOLDS) {
		if (args[0] === 'make:view' && !react) {
			await assert.rejects(strata(app, args), /the application does not use views/);
			assert.equal(existsSync(join(app, 'resources/js/pages/authoring-probe/index.tsx')), false);
		} else {
			await strata(app, args);
		}
	}
}

try {
	if (!compileOnly) {
		starterLocalFixtureUrl(process.env.REDIS_URL, ['redis:', 'rediss:']);
	}

	const archives = join(root, 'archives');

	await mkdir(archives);
	await rootOwner.prepare(archives);
	process.env.STRATA_TEST_PACKAGE_DIR = archives;
	const installs = new Map<string, string>();

	const apps: Array<{
		profile: (typeof profiles)[number];
		record: (typeof records)[number];
		app: string;
	}> = [];

	for (const profile of profiles) {
		assert.ok(!stopping, 'Profile qualification interrupted');
		const installers = 'installers' in profile ? profile.installers : [];

		const record = {
			name: profile.name,
			stages: {
				generation: 'pending',
				install: 'pending',
				capabilities: 'not-run',
				scaffolds: 'not-run',
				typecheck: 'pending',
				migration: 'not-run',
				boot: 'not-run',
				httpTest: 'not-run',
				cleanup: 'not-run',
			},
		};

		records.push(record);
		const app = join(root, profile.name);

		generateProject({
			projectName: profile.name,
			targetDir: app,
			flags: profile.flags,
			templateRoot: resolveTemplateRoot(),
		});
		record.stages.generation = 'pass';
		const file = join(app, 'package.json');

		const manifest = JSON.parse(await readFile(file, 'utf8'));

		useStrataPackage(manifest, await candidatePackage(root));

		// The generated range is a minimum: that compiler is the one every profile typechecks with.
		const compiler: string = manifest.devDependencies.typescript.replace(/^\^/, '');

		manifest.devDependencies.typescript = compiler;
		await writeFile(file, JSON.stringify(manifest));
		// Exact semantic equality, including overrides and dev dependencies, before sharing resolution.
		const key = starterInstallIdentity(manifest);

		// `strata install` adds packages, so such an application shares its installation with none.
		const existing = installers.length ? undefined : installs.get(key);

		if (existing) {
			await symlink(join(existing, 'node_modules'), join(app, 'node_modules'), 'dir');
			record.stages.install = 'shared-identical-manifest';
		} else {
			await run([process.execPath, 'install', '--prefer-offline'], app);
			installs.set(installers.length ? profile.name : key, app);
			record.stages.install = 'pass';
		}

		const installed = await Bun.file(join(app, 'node_modules/typescript/package.json')).json();

		assert.equal(installed.version, compiler, 'The declared minimum TypeScript is installed');

		apps.push({ profile, app, record });
	}

	let cursor = 0;

	await joinWorkers(
		Array.from({ length: 2 }, async () => {
			while (!stopping && cursor < apps.length) {
				const item = apps[cursor++];

				if (!item) {
					break;
				}

				const { app, profile, record } = item;

				let stage: 'capabilities' | 'scaffolds' | 'typecheck' = 'typecheck';

				try {
					if ('installers' in profile) {
						stage = 'capabilities';
						for (const name of profile.installers) {
							await strata(app, ['install', name]);
						}

						record.stages.capabilities = 'pass';
					}

					if (profile.name.startsWith('public-')) {
						stage = 'scaffolds';
						await scaffold(app, profile.flags.frontend !== 'api');
						record.stages.scaffolds = 'pass';
					}

					stage = 'typecheck';
					await run(
						[process.execPath, 'run', 'check', '--noUnusedLocals', '--noUnusedParameters'],
						app,
					);
					record.stages.typecheck = 'pass';
				} catch (error) {
					record.stages[stage] = 'fail';
					(record as (typeof records)[number]).error = String(error);
				}
			}
		}),
	);

	if (!compileOnly) {
		// Each profile owns an empty database and restricted runtime role; no cross-profile history.
		let runtimeCursor = 0;

		await joinWorkers(
			Array.from({ length: 2 }, async () => {
				while (!stopping && runtimeCursor < apps.length) {
					const item = apps[runtimeCursor++];

					if (item?.record.stages.typecheck !== 'pass') {
						continue;
					}

					const { app, record } = item;

					const databases: Awaited<ReturnType<typeof createStarterPairwiseDatabase>>[] = [];

					try {
						const fixture = await createStarterPairwiseDatabase(item.profile.flags.workspaces);

						databases.push(fixture);
						const env: Record<string, string | undefined> = { ...runtimeEnv };

						for (const line of (await readFile(join(app, '.env.example'), 'utf8')).split('\n')) {
							const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);

							if (match?.[1] && match[2] !== undefined) {
								env[match[1]] = match[2];
							}
						}

						// The developer fills these in; boot checks presence, and nothing calls them.
						for (const key of CAPABILITIES.flatMap((capability) => capability.required)) {
							if (env[key] === '') {
								env[key] = /(_URL|_URI|_ISSUER)$/.test(key)
									? 'http://127.0.0.1:8080'
									: `pairwise-${key}`;
							}
						}

						Object.assign(env, {
							DATABASE_URL: fixture.runtimeUrl,
							MIGRATION_DATABASE_URL: undefined,
							TEST_DATABASE_URL: undefined,
							TEST_OPERATIONS_DATABASE_URL: undefined,
							TEST_MIGRATION_DATABASE_URL: undefined,
							APP_DATABASE_URL: fixture.runtimeUrl,
							OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
							REDIS_URL: process.env.REDIS_URL,
							APP_KEY_PREFIX: `pairwise-${crypto.randomUUID()}`,
							TOKEN_HASH_PEPPER: 'pairwise-owned-token-pepper',
							KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
							MAIL_HOST: '127.0.0.1',
							MAIL_PORT: '1025',
							PAIRWISE_FRONTEND: item.profile.flags.frontend ?? 'react',
						});
						// A blank migration is for its author to write, and refuses to run until then.
						for (const stub of new Bun.Glob(
							'src/db/migrations/*_schema_contract_probe.ts',
						).scanSync(app)) {
							await rm(join(app, stub));
						}

						await run([process.execPath, 'run', 'db:migrate'], app, {
							...env,
							MIGRATION_DATABASE_URL: fixture.migrationUrl,
							STRATA_APP_PASSWORD: process.env.STRATA_APP_PASSWORD,
						});
						record.stages.migration = 'pass';
						const probe = join(app, 'pairwise-boot.ts');

						await writeFile(
							probe,
							await readFile(
								join(import.meta.dir, '../tests/fixtures/starter-pairwise-boot.ts.txt'),
								'utf8',
							),
						);
						await run([process.execPath, probe], app, env);
						record.stages.boot = 'pass';

						// The generated tests migrate their own database and run on a copy of it.
						const test = await createStarterPairwiseDatabase(item.profile.flags.workspaces);

						databases.push(test);
						const testing = {
							...env,
							TEST_DATABASE_URL: test.runtimeUrl,
							TEST_MIGRATION_DATABASE_URL: test.migrationUrl,
							TEST_OPERATIONS_DATABASE_URL: test.operationsUrl,
							// The booted application has stopped, so its Redis server is free for the tests.
							REDIS_URL: undefined,
							TEST_REDIS_URL: env.REDIS_URL,
						};

						await run([process.execPath, 'run', 'db:migrate:test'], app, {
							...testing,
							STRATA_APP_PASSWORD: process.env.STRATA_APP_PASSWORD,
						});

						// Verify that test migrations alone prepare the documented local workspace.
						if (item.profile.flags.workspaces) {
							const db = createBunSqlPool({ url: test.migrationUrl, max: 1 });

							try {
								const [workspace] = await db.unsafe(
									"SELECT id FROM workspaces WHERE slug = 'default'",
								);

								assert.equal(workspace?.id, 1);
							} finally {
								await db.close();
							}
						}

						const testOutput = await run(
							[process.execPath, 'test', 'tests/http.test.ts'],
							app,
							testing,
						);

						assert.match(testOutput, /\(pass\) the application is ready/);
						record.stages.httpTest = 'pass';
					} catch (error) {
						if (record.stages.migration !== 'pass') {
							record.stages.migration = 'fail';
						} else if (record.stages.boot !== 'pass') {
							record.stages.boot = 'fail';
						} else {
							record.stages.httpTest = 'fail';
						}

						(record as (typeof records)[number]).error = String(error);
					} finally {
						for (const fixture of databases.reverse()) {
							try {
								assert.ok(
									!unresolvedChild,
									'Unconfirmed command termination; owned database retained',
								);
								await fixture.close();

								if (record.stages.cleanup !== 'fail') {
									record.stages.cleanup = 'pass';
								}
							} catch (error) {
								record.stages.cleanup = 'fail';
								const row = record as (typeof records)[number];

								row.error = [row.error, String(error)].filter(Boolean).join('\n');
							}
						}
					}
				}
			}),
		);
	}

	const failures = records.filter((record) => record.error);

	console.log(
		JSON.stringify(
			{
				publicProfiles: publicProfiles.length,
				compilerProfiles: inventory.profiles.length,
				installProfiles: starterInstallProfiles.length,
				profiles: records.length,
				installedGraphs: installs.size,
				typechecked: records.filter((r) => r.stages.typecheck === 'pass').length,
				booted: records.filter((r) => r.stages.boot === 'pass').length,
				httpTests: records.filter((r) => r.stages.httpTest === 'pass').length,
				failures: failures.map((r) => ({ name: r.name, error: r.error })),
			},
			null,
			2,
		),
	);

	if (failures.length) {
		process.exitCode = 1;
	}
} finally {
	const rootDisposition = await rootOwner.cleanup(children.size > 0 || unresolvedChild);

	if (rootDisposition === 'retained') {
		console.error(`Unconfirmed child remains; retained qualification root: ${root}`);
	}

	process.off('SIGTERM', terminate);
	process.off('SIGINT', terminate);
}
