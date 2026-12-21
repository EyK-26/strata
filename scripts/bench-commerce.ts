/** Compare installed consumers. Each invocation owns a database, role, directory and Redis namespace. */
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

import { RedisClient } from 'bun';

import { availablePort } from '../tests/helpers/childSupervisor';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

import { candidatePackage } from './candidate-packages';

const versions = ['14.0.0', 'candidate'] as const;

const smoke = process.argv.includes('--quick');

const redisControl = process.argv
	.slice(3)
	.find((arg) => arg.startsWith('--redis-control='))
	?.slice('--redis-control='.length);

const fixed = Boolean(redisControl) || process.argv.includes('--fixed-source');

const wire = process.argv
	.slice(3)
	.find((arg) => arg.startsWith('--wire='))
	?.slice(7);

const rounds = smoke ? 1 : 4;

const results = process.argv[2];

assert(
	process.argv
		.slice(3)
		.every(
			(arg) =>
				['--quick', '--fixed-source'].includes(arg) ||
				/^--wire=[0-9]+$/.test(arg) ||
				/^--redis-control=.+\.tgz$/.test(arg),
		),
	'Invalid benchmark option',
);

assert(
	results && !results.startsWith('-'),
	'Usage: bun scripts/bench-commerce.ts OUTPUT.jsonl [--quick] [--fixed-source] [--wire=MS | --redis-control=CORE.tgz]',
);
assert(!(await Bun.file(results).exists()), 'Use a fresh output path');
assert(!redisControl || wire === undefined, 'Redis and protocol comparisons are separate');
const redisUrl = process.env.REDIS_URL;

assert(redisUrl, 'A disposable Redis instance is required');
const dir = join(import.meta.dir, '../tests/fixtures/commercial');

const current = (
	await Bun.file(join(import.meta.dir, '../packages/strata-core/package.json')).json()
).version;

// Both public generator packages bundle the same CLI. Install them away from
// the workspace so app generation also exercises the packaged templates.
const generatorRoot = await mkdtemp(join(tmpdir(), 'strata-commerce-'));

async function generators(version: (typeof versions)[number]) {
	const cwd = join(generatorRoot, version);

	await mkdir(cwd);
	const installed = version === 'candidate' ? current : version;

	const dependencies: Record<string, string> = {};

	for (const [name, folder] of [
		['create-strata', 'create-strata'],
		['@getstrata/starter', 'strata-starter'],
	] as const) {
		if (version === 'candidate') {
			const pack = Bun.spawnSync(['npm', 'pack', '--silent', '--pack-destination', cwd], {
				cwd: join(import.meta.dir, '../packages', folder),
			});

			assert.equal(pack.exitCode, 0, pack.stderr.toString());
			dependencies[name] = `file:./${pack.stdout.toString().trim()}`;
		} else {
			dependencies[name] = version;
		}
	}

	await Bun.write(join(cwd, 'package.json'), JSON.stringify({ private: true, dependencies }));
	const install = Bun.spawnSync([process.execPath, 'install'], { cwd });

	assert.equal(install.exitCode, 0, install.stderr.toString());
	const lock = await readLock(cwd);

	const entry = join(cwd, 'node_modules/create-strata/dist/cli.js');

	for (const [name, spec] of Object.entries(dependencies)) {
		const dir = join(cwd, 'node_modules', name);

		const pkg = await Bun.file(join(dir, 'package.json')).json();

		assert.equal(pkg.name, name);
		assert.equal(pkg.version, installed);
		assertSource(lock, name, spec, version);
		// Bun annotates the bundles with source paths relative to their package.
		const code = await Bun.file(join(dir, 'dist/cli.js')).text();

		const source = await Bun.file(entry).text();

		assert(
			code === source.replaceAll(/^\/\/ \.\.\/strata-starter\//gm, '// ') || code === source,
			'Public generators differ',
		);
	}

	return entry;
}

async function readLock(root: string) {
	return Bun.JSONC.parse(await Bun.file(join(root, 'bun.lock')).text()) as {
		packages: Record<string, [string]>;
	};
}

function assertSource(
	lock: Awaited<ReturnType<typeof readLock>>,
	name: string,
	spec: string,
	version: (typeof versions)[number],
) {
	const entry = lock.packages[name]?.[0];

	assert(entry, `No lock entry for ${name}`);

	if (version === 'candidate') {
		assert(spec.startsWith('file:') && spec.endsWith('.tgz'));
		assert(
			entry.endsWith(spec.slice(spec.lastIndexOf('/') + 1)),
			`Wrong archive for ${name}: ${entry}`,
		);
	} else {
		assert.equal(spec, version);
		assert.equal(entry, `${name}@${version}`);
	}
}

const stream = Bun.file(results).writer();

async function measure(
	version: (typeof versions)[number],
	round: number,
	group: 'shop' | 'components' | 'contention' | 'none' | 'redis',
	installedGenerator: string,
	controlCore?: string,
) {
	const tenancy = group === 'none' ? 'none' : 'rls';

	const prefix = `shop-${crypto.randomUUID()}`;

	const fixture = await createGeneratedSecurityApp(
		tenancy,
		['--cache=redis', '--queue=redis', '--no-saml', '--no-scim', '--no-metrics', '--no-docker'],
		{
			publishedVersion: version === 'candidate' ? (fixed ? '14.0.0' : undefined) : version,
			publicProfile: true,
			installedGenerator,
			runtimeRole: 'dedicated',
		},
	);

	const { app } = fixture;

	const redis = new RedisClient(redisUrl);

	try {
		const installed = version === 'candidate' ? current : version;

		const parts = ['core', 'bootstrap', 'cli'] as const;

		const manifest = await Bun.file(join(app, 'package.json')).json();

		if (fixed && version === 'candidate') {
			for (const part of parts) {
				const archive =
					part === 'core' && controlCore
						? resolve(controlCore)
						: await candidatePackage(part, dirname(app));

				manifest.dependencies[`@getstrata/${part}`] = `file:${archive}`;
			}

			await Bun.write(join(app, 'package.json'), JSON.stringify(manifest));
			const install = Bun.spawnSync([process.execPath, 'install'], {
				cwd: app,
				stdout: 'pipe',
				stderr: 'pipe',
			});

			assert.equal(install.exitCode, 0, install.stderr.toString());
		}

		const lock = await readLock(app);

		const installedRoot = await realpath(join(app, 'node_modules'));

		for (const part of parts) {
			const name = `@getstrata/${part}`;

			const location = await realpath(join(installedRoot, name));

			assert(location.startsWith(installedRoot + sep));
			const pkg = await Bun.file(join(location, 'package.json')).json();

			assert.equal(pkg.name, name);
			assert.equal(pkg.version, installed);
			const spec = manifest.dependencies[name];

			assertSource(lock, name, spec, version);
		}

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
					`${args[0]} failed for ${version}: ${child.stderr.toString().slice(-1800)}`,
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
				'CatalogPage.tsx.txt': 'resources/js/Pages/Shop/Catalog.tsx',
				'benchOrmRoutes.ts.txt': 'src/modules/bench-orm/index.ts',
			});
			for (const helper of ['Auth', 'Orm', 'Files', 'Workers', 'Soak']) {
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
			SAMPLES: smoke ? '4' : wire !== undefined ? '20' : '120',
			SHOP_GROUP: group,
			...(wire !== undefined ? { WIRE_DELAY: wire } : {}),
		});
		const rows = await Bun.file(join(app, 'measurements.json')).json();

		assert(Array.isArray(rows) && rows.length > 0);

		if (group === 'redis') {
			const batches = rows.filter((row) => row.name === 'redis-tenant-sustained');

			assert.equal(batches.length, 1);
			assert.equal(batches[0].n, smoke ? 4 : 1000);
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

		const label = controlCore ? 'control' : version;

		for (const row of rows) {
			stream.write(
				`${JSON.stringify({
					...row,
					version: label,
					installed,
					round,
					group,
					tenancy,
					quick: smoke,
					fixed,
					wire: wire === undefined ? null : Number(wire),
				})}\n`,
			);
		}

		await stream.flush();
		console.log(`Round ${round} · ${label}/${group} · ${rows.length} workloads`);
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

async function compareRedis(generator: string, control: string) {
	// Each package set runs twice in each position and precedes each peer equally often.
	const builds = ['14.0.0', 'candidate', 'control'] as const;

	const orders = [
		[0, 1, 2],
		[2, 1, 0],
		[1, 2, 0],
		[0, 2, 1],
		[2, 0, 1],
		[1, 0, 2],
	] as const;

	for (const [round, order] of orders.entries()) {
		for (const position of order) {
			const build = builds[position];

			await measure(
				build === 'control' ? 'candidate' : build,
				round + 1,
				'redis',
				generator,
				build === 'control' ? control : undefined,
			);
		}

		if (smoke) {
			break;
		}
	}
}

async function compare() {
	const baseline = await generators('14.0.0');

	if (redisControl) {
		return compareRedis(baseline, redisControl);
	}

	const candidate = fixed ? baseline : await generators('candidate');

	for (let round = 0; round < rounds; round++) {
		for (const version of round % 2 === 0 ? versions : [...versions].reverse()) {
			const generator = version === 'candidate' ? candidate : baseline;

			await measure(version, round + 1, 'shop', generator);

			if (wire === undefined) {
				await measure(version, round + 1, 'contention', generator);
				await measure(version, round + 1, 'components', generator);
				await measure(version, round + 1, 'none', generator);
			}
		}
	}
}

try {
	await compare();
} finally {
	await stream.end();
	await rm(generatorRoot, { recursive: true, force: true });
}
