/** Compare installed consumers. Each invocation owns a database, role, directory and Redis namespace. */
import assert from 'node:assert/strict';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { RedisClient } from 'bun';

import { availablePort } from '../tests/helpers/childSupervisor';
import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';

const versions = ['12.0.1', '13.0.0', 'candidate'] as const;

const smoke = process.argv.includes('--quick');

const results = process.argv[2];

assert(
	results && !results.startsWith('-'),
	'Usage: bun scripts/bench-commerce.ts OUTPUT.jsonl [--quick]',
);
assert(!(await Bun.file(results).exists()), 'Use a fresh output path');
const redisUrl = process.env.REDIS_URL;

assert(redisUrl, 'A disposable Redis instance is required');
const dir = join(import.meta.dir, '../tests/fixtures/commercial');

const current = (
	await Bun.file(join(import.meta.dir, '../packages/strata-core/package.json')).json()
).version;

const stream = Bun.file(results).writer();

async function measure(version: (typeof versions)[number], round: number) {
	const prefix = `shop-${crypto.randomUUID()}`;

	const fixture = await createGeneratedSecurityApp(
		'rls',
		['--cache=redis', '--queue=redis', '--no-saml', '--no-scim', '--no-metrics', '--no-docker'],
		{
			publishedVersion: version === 'candidate' ? undefined : version,
			publicProfile: true,
			runtimeRole: 'dedicated',
		},
	);

	const { app } = fixture;

	const redis = new RedisClient(redisUrl);

	try {
		const installed = version === 'candidate' ? current : version;

		for (const name of ['core', 'bootstrap', 'cli']) {
			const pkg = await Bun.file(join(app, 'node_modules/@getstrata', name, 'package.json')).json();

			assert.equal(pkg.version, installed);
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

		run([cli, 'make:event', 'OrderPlaced']);
		run([cli, 'make:listener', 'Shop/PrepareReceipt', '--event=order.placed', '--durable']);
		for (const [file, target] of Object.entries({
			'shop.ts.txt': 'src/modules/shop/index.ts',
			'benchmarkRoutes.ts.txt': 'src/modules/benchmark/index.ts',
			'0010_shop.ts.txt': 'src/db/migrations/0010_shop.ts',
			'CatalogPage.tsx.txt': 'resources/js/Pages/Shop/Catalog.tsx',
			'workloads.ts.txt': 'workloads.ts',
		})) {
			const destination = join(app, target);

			await mkdir(dirname(destination), { recursive: true });
			await copyFile(join(dir, file), destination);
		}

		run(['run', 'db:migrate'], { MIGRATION_DATABASE_URL: fixture.migrationUrl });
		run(['workloads.ts'], {
			SHOP_FIXTURE_SEED_URL: fixture.migrationUrl,
			SAMPLES: smoke ? '4' : '120',
		});
		const rows = await Bun.file(join(app, 'measurements.json')).json();

		assert(Array.isArray(rows) && rows.length > 0);
		for (const row of rows) {
			stream.write(JSON.stringify({ version, installed, round, ...row }) + '\n');
		}

		await stream.flush();
		console.log(`Round ${round} · ${version} · ${rows.length} workloads`);
	} finally {
		try {
			let cursor = '0';

			do {
				const [next, keys] = await redis.scan(cursor, 'MATCH', prefix + ':*');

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

try {
	for (let round = 0; round < (smoke ? 1 : 3); round++) {
		for (const version of [...versions.slice(round), ...versions.slice(0, round)]) {
			await measure(version, round + 1);
		}
	}
} finally {
	await stream.end();
}
