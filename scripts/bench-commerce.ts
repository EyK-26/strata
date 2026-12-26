/**
 * Compare applications installed from a base commit's packages with ones installed from the
 * working tree's. Each invocation owns a database, role, directory and Redis namespace.
 */
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { RedisClient } from 'bun';

import { availablePort } from '../tests/helpers/childSupervisor';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

import { parseOptions } from './bench-commerce-options';
import {
	buildPackages,
	extractCommit,
	generatorNames,
	type PackageArtifact,
	packageSpec,
	packedArtifact,
	resolveCommit,
	runtimeNames,
	verifyInstall,
	verifyRuntimePeers,
} from './bench-commerce-packages';
import { installerEnvironment } from './installer-environment';

const { output, base, quick, shopOnly, fixed, wire, redisControl } = parseOptions(
	process.argv.slice(2),
);

assert(!(await Bun.file(output).exists()), 'Use a fresh output path');
const redisUrl = process.env.REDIS_URL;

assert(redisUrl, 'A disposable Redis instance is required');
const root = join(import.meta.dir, '..');

const dir = join(root, 'tests/fixtures/commercial');

const baseCommit = resolveCommit(root, base);

const archiveRoot = await realpath(await mkdtemp(join(tmpdir(), 'strata-commerce-')));

const stream = Bun.file(output).writer();

const groups =
	wire !== null
		? (['shop'] as const)
		: shopOnly
			? (['shop', 'contention'] as const)
			: (['shop', 'contention', 'components', 'none'] as const);

const rounds = quick ? 1 : 4;

type Group = (typeof groups)[number] | 'redis';

type Generator = { entry: string; artifacts: PackageArtifact[] };

type Side = { side: 'A' | 'B' | 'control'; generator: Generator; runtime: PackageArtifact[] };

function install(cwd: string, flags: string[] = []) {
	const child = Bun.spawnSync([process.execPath, 'install', ...flags], {
		cwd,
		env: installerEnvironment(),
		timeout: 180000,
	});

	assert.equal(child.exitCode, 0, child.stderr.toString());
}

// Both public generator packages bundle the same CLI. Install them away from
// the workspace so app generation also exercises the packaged templates.
async function installGenerator(artifacts: PackageArtifact[], label: string): Promise<Generator> {
	const cwd = join(archiveRoot, label);

	await mkdir(cwd);
	const dependencies = Object.fromEntries(
		artifacts.map((artifact) => [artifact.name, packageSpec(artifact)]),
	);

	await Bun.write(join(cwd, 'package.json'), JSON.stringify({ private: true, dependencies }));
	install(cwd);
	await verifyInstall(cwd, artifacts);
	const entry = join(cwd, 'node_modules/create-strata/dist/cli.js');

	const creator = await Bun.file(entry).text();

	const starter = await Bun.file(join(cwd, 'node_modules/@getstrata/starter/dist/cli.js')).text();

	// Bun annotates the bundles with source paths relative to their package.
	assert(
		creator === starter || creator.replaceAll(/^\/\/ \.\.\/strata-starter\//gm, '// ') === starter,
		'Public generators differ',
	);

	return { entry, artifacts };
}

async function buildSide(side: 'A' | 'B', source: string): Promise<Side> {
	const artifacts = await buildPackages(source, join(archiveRoot, `${side}-archives`));

	const runtime = artifacts.filter(({ name }) => runtimeNames.some((part) => part === name));

	const generators = artifacts.filter(({ name }) => generatorNames.some((part) => part === name));

	return { side, runtime, generator: await installGenerator(generators, `${side}-generator`) };
}

async function measure({ side, generator, runtime }: Side, round: number, group: Group) {
	const tenancy = group === 'none' ? 'none' : 'rls';

	const prefix = `shop-${crypto.randomUUID()}`;

	const [core, bootstrap, framework, cliArchive] = runtime;

	assert(core && bootstrap && framework && cliArchive);
	const fixture = await createGeneratedSecurityApp(
		tenancy,
		['--cache=redis', '--queue=redis', '--no-saml', '--no-scim', '--no-metrics', '--no-docker'],
		{
			publicProfile: true,
			installed: {
				generator: generator.entry,
				archives: {
					core: core.archive,
					bootstrap: bootstrap.archive,
					framework: framework.archive,
					cli: cliArchive.archive,
				},
			},
			runtimeRole: 'dedicated',
		},
	);

	const { app } = fixture;

	const redis = new RedisClient(redisUrl);

	try {
		await verifyInstall(app, runtime);
		await verifyRuntimePeers(app);

		const port = await availablePort();

		const env = {
			PATH: process.env.PATH,
			APP_ENV: 'local',
			APP_URL: `http://127.0.0.1:${port}`,
			PORT: String(port),
			APP_KEY_PREFIX: prefix,
			API_PREFIX: '/api/v1',
			CACHE_DRIVER: 'redis',
			QUEUE_DRIVER: 'redis',
			REDIS_URL: redisUrl,
			TENANT_DEV_HEADERS: 'true',
			OTEL_SDK_DISABLED: 'true',
			RATE_LIMIT_PER_MINUTE: '100000',
			MAX_REQUEST_BODY_BYTES: '5242880',
			SESSION_SECRET: crypto.randomUUID(),
			TOKEN_HASH_PEPPER: crypto.randomUUID(),
			SIGNED_URL_SECRET: crypto.randomUUID(),
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			DATABASE_URL: fixture.runtimeUrl,
			OPERATIONS_DATABASE_URL: fixture.operationsUrl,
		};

		function run(args: string[], extra: Record<string, string> = {}) {
			const child = Bun.spawnSync(['bun', '--no-env-file', ...args], {
				cwd: app,
				env: { ...env, ...extra },
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 180000,
			});

			if (child.exitCode !== 0) {
				throw new Error(
					`${args[0]} failed for ${side}/${group}: ${child.stderr.toString().slice(-4000)}`,
				);
			}
		}

		const cli = 'node_modules/@getstrata/cli/cli.ts';

		const files: Record<string, string> = {
			'workloads.ts.txt': 'workloads.ts',
			'benchWire.ts.txt': 'benchWire.ts',
			'benchCache.ts.txt': 'src/modules/bench-cache/index.ts',
		};

		if (tenancy === 'rls') {
			run([cli, 'make:event', 'OrderPlaced']);
			run([cli, 'make:listener', 'Shop/PrepareReceipt', '--event=order.placed', '--durable']);
			Object.assign(files, {
				'shop.ts.txt': 'src/modules/shop/index.ts',
				'benchmarkRoutes.ts.txt': 'src/modules/benchmark/index.ts',
				'0010_shop.ts.txt': 'src/db/migrations/0010_shop.ts',
				'CatalogPage.tsx.txt': 'resources/js/pages/shop/catalog.tsx',
				'PrepareReceipt.ts.txt': 'src/listeners/Shop/PrepareReceipt.ts',
				'benchOrmRoutes.ts.txt': 'src/modules/bench-orm/index.ts',
			});
			for (const helper of ['Auth', 'Orm', 'Files', 'Persistence', 'Workers', 'Soak']) {
				files[`bench${helper}.ts.txt`] = `bench${helper}.ts`;
			}
		}

		for (const [file, target] of Object.entries(files)) {
			const destination = join(app, target);

			await mkdir(dirname(destination), { recursive: true });
			await copyFile(join(dir, file), destination);
		}

		run(['run', 'db:migrate'], { MIGRATION_DATABASE_URL: fixture.migrationUrl });
		run(['workloads.ts'], {
			SHOP_FIXTURE_SEED_URL: fixture.migrationUrl,
			SAMPLES: quick ? '4' : wire !== null ? '20' : '120',
			SHOP_GROUP: group,
			...(wire !== null ? { WIRE_DELAY: String(wire) } : {}),
		});
		const rows = await Bun.file(join(app, 'measurements.json')).json();

		assert(Array.isArray(rows) && rows.length > 0);

		if (group === 'redis') {
			const batches = rows.filter((row) => row.name === 'redis-tenant-sustained');

			assert.equal(batches.length, 1);
			assert.equal(batches[0].n, quick ? 4 : 1000);
			assert.equal(batches[0].concurrency, 4);
			assert.equal(batches[0].retries, 0);
			assert.equal(batches[0].redisXackPerOp, 1);
			for (const value of [
				batches[0].perSecond,
				batches[0].cpuUsPerOp,
				batches[0].p95,
				batches[0].maxLagMs,
				batches[0].admissionToHandlerMs.p95,
				batches[0].settlementMs,
			]) {
				assert(Number.isFinite(value) && value >= 0);
			}
		}

		const packages = Object.fromEntries(
			[...runtime, ...generator.artifacts].map(({ name, integrity }) => [name, integrity]),
		);

		for (const row of rows) {
			stream.write(
				`${JSON.stringify({
					...row,
					side,
					base: baseCommit,
					packages,
					round,
					group,
					tenancy,
					quick,
					shopOnly,
					fixed,
					wire,
				})}\n`,
			);
		}

		await stream.flush();
		console.log(`Round ${round} · ${side}/${group} · ${rows.length} workloads`);
	} finally {
		try {
			let cursor = '0';

			do {
				const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`);

				if (keys.length) {
					await redis.del(...keys);
				}

				cursor = next;
			} while (cursor !== '0');
		} finally {
			redis.close();
			await fixture.close();
		}
	}
}

async function compare() {
	const checkout = join(archiveRoot, 'base');

	await extractCommit(root, baseCommit, checkout);
	install(checkout, ['--frozen-lockfile', '--ignore-scripts']);
	const a = await buildSide('A', checkout);

	const built = await buildSide('B', root);

	// With fixed source, both applications come from the base commit's generator.
	const b = fixed ? { ...built, generator: a.generator } : built;

	if (redisControl) {
		const path = join(archiveRoot, 'redis-control.tgz');

		await copyFile(resolve(redisControl), path);
		const [candidateCore, ...others] = b.runtime;

		assert(candidateCore);
		const controlCore = await packedArtifact('@getstrata/core', candidateCore.version, path);

		const control: Side = { ...b, side: 'control', runtime: [controlCore, ...others] };

		// Each package set runs twice in each position and precedes each peer equally often.
		const orders = [
			[a, b, control],
			[control, b, a],
			[b, control, a],
			[a, control, b],
			[control, a, b],
			[b, a, control],
		];

		for (const [round, order] of orders.entries()) {
			for (const side of order) {
				await measure(side, round + 1, 'redis');
			}

			if (quick) {
				break;
			}
		}

		return;
	}

	for (let round = 0; round < rounds; round++) {
		for (const side of round % 2 === 0 ? [a, b] : [b, a]) {
			for (const group of groups) {
				await measure(side, round + 1, group);
			}
		}
	}
}

try {
	await compare();
} finally {
	try {
		await stream.end();
	} finally {
		await rm(archiveRoot, { recursive: true, force: true });
	}
}
