import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CAPABILITIES } from '../packages/strata-cli/src/capabilities';
import { generateProject, resolveTemplateRoot } from '../packages/strata-starter/src/generate';
import { layersFromFlags, parseCreateStrataArgs } from '../packages/strata-starter/src/parseArgs';
import { createNativePostgresPool } from '../src/core/database/postgresNative';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { starterInstallIdentity } from '../tests/helpers/starterInstallIdentity';
import { starterJourneyProfiles } from '../tests/helpers/starterJourneyProfiles';
import {
	createStarterPairwiseDatabase,
	starterLocalFixtureUrl,
} from '../tests/helpers/starterPairwiseDatabase';
import { createStarterPairwiseInventory } from '../tests/helpers/starterPairwiseProfiles';

import { candidatePackage } from './candidate-packages';
/** Bounded installed-candidate qualification; never substitutes planning coverage for execution. */
import { writeComposition } from './generated-app.ts';
import { installerEnvironment } from './installer-environment';
import { StarterQualificationRoot } from './starter-qualification-root';

// A guard renderer can support combinations that the public CLI intentionally
// does not offer. Keep those compiler checks distinct from public starter evidence.
const inventory = createStarterPairwiseInventory();

const publicProfiles = starterJourneyProfiles.map(({ name, frontend, tenancy, auth }) => {
	const layers = layersFromFlags(
		parseCreateStrataArgs([
			name,
			'--yes',
			`--frontend=${frontend}`,
			`--tenancy=${tenancy}`,
			...(auth === 'cookie-token' ? ['--api-tokens'] : []),
		]),
	);

	assert.equal(layers.auth, auth);
	assert.equal(layers.frontend, frontend);
	assert.equal(layers.tenancy, tenancy);

	return { name: `public-${name}`, layers, source: 'public' as const };
});

assert.equal(publicProfiles.length, 6);
const profiles = [...publicProfiles, ...inventory.profiles];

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
		const record = {
			name: profile.name,
			stages: {
				generation: 'pending',
				install: 'pending',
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
			layers: profile.layers,
			templateRoot: resolveTemplateRoot(),
		});
		writeComposition(app);
		record.stages.generation = 'pass';
		const file = join(app, 'package.json');

		const manifest = JSON.parse(await readFile(file, 'utf8'));

		for (const part of ['core', 'bootstrap', 'cli'] as const) {
			manifest.dependencies[`@getstrata/${part}`] = `file:${await candidatePackage(part, root)}`;
		}

		await writeFile(file, JSON.stringify(manifest));
		// Exact semantic equality, including overrides and dev dependencies, before sharing resolution.
		const key = starterInstallIdentity(manifest);

		const existing = installs.get(key);

		if (existing) {
			await symlink(join(existing, 'node_modules'), join(app, 'node_modules'), 'dir');
			record.stages.install = 'shared-identical-manifest';
		} else {
			await run([process.execPath, 'install', '--prefer-offline'], app);
			installs.set(key, app);
			record.stages.install = 'pass';
		}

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

				try {
					await run([process.execPath, 'run', 'check'], item.app);
					item.record.stages.typecheck = 'pass';
				} catch (error) {
					item.record.stages.typecheck = 'fail';
					(item.record as (typeof records)[number]).error = String(error);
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
						const fixture = await createStarterPairwiseDatabase(item.profile.layers.tenancy);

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
								env[key] = key === 'OIDC_ISSUER' ? 'http://127.0.0.1:8080' : `pairwise-${key}`;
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
						});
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

						// Exercise the generated test migration path without granting the HTTP test owner credentials.
						const test = await createStarterPairwiseDatabase(item.profile.layers.tenancy);

						databases.push(test);
						const testing = {
							...env,
							TEST_DATABASE_URL: test.runtimeUrl,
							TEST_OPERATIONS_DATABASE_URL: test.operationsUrl,
							// The Redis drivers need a second server; this test runs without them.
							CACHE_DRIVER: 'array',
							QUEUE_DRIVER: 'sync',
						};

						await run([process.execPath, 'run', 'db:migrate:test'], app, {
							...testing,
							TEST_MIGRATION_DATABASE_URL: test.migrationUrl,
							STRATA_APP_PASSWORD: process.env.STRATA_APP_PASSWORD,
						});

						// Verify that test migrations alone prepare the documented local workspace.
						if (item.profile.layers.tenancy === 'rls') {
							const db = createNativePostgresPool({ url: test.migrationUrl, max: 1 });

							try {
								const [tenant] = await db.unsafe("SELECT id FROM tenant WHERE slug = 'default'");

								assert.equal(tenant?.id, 1);
							} finally {
								await db.close();
							}
						}

						const testOutput = await run(
							[process.execPath, 'test', 'tests/http.test.ts'],
							app,
							testing,
						);

						assert.match(testOutput, /\(pass\) application HTTP composition/);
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
