import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { RedisClient } from 'bun';

import { encryptionKeyring } from '../tests/helpers/encryptionKeyring';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import { startOwnedMailpit } from '../tests/helpers/ownedMailpit';

import { writeComposition } from './generated-app.ts';
import { installerEnvironment } from './installer-environment';

const repo = dirname(import.meta.dir);

function run(cwd: string, cmd: string[], env = process.env) {
	const result = Bun.spawnSync(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe', timeout: 90000 });

	const out = result.stdout.toString();

	assert.equal(result.exitCode, 0, `${cmd.join(' ')} failed\n${out}\n${result.stderr.toString()}`);

	return out.trim();
}

const prefix = `commercial-${crypto.randomUUID()}`;

const redisUrl = process.env.REDIS_URL;

assert.ok(redisUrl, 'A disposable Redis server is required.');

const installEnv = installerEnvironment();

async function clearOwnedKeys() {
	const redis = new RedisClient(redisUrl);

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
	}
}

// Reuse the installed-app harness solely for disposable database ownership and
// candidate archive locations. Generate a separate consumer with the packed CLI.
const fixture = await createGeneratedSecurityApp('rls', [], { runtimeRole: 'dedicated' });

try {
	const root = await mkdtemp(join(dirname(fixture.app), 'commercial-'));

	const packed = run(join(repo, 'packages/create-strata'), [
		'npm',
		'pack',
		'--silent',
		'--pack-destination',
		root,
	]);

	await Bun.write(
		join(root, 'package.json'),
		JSON.stringify({ private: true, dependencies: { 'create-strata': `file:./${packed}` } }),
	);
	run(root, ['bun', 'install', '--prefer-offline'], installEnv);
	run(
		root,
		[
			'bun',
			'node_modules/create-strata/dist/cli.js',
			'shop',
			'--frontend=react',
			'--api-tokens',
			'--passkeys',
			'--mfa',
			'--email-verification',
			'--tenancy=rls',
			'--cache=redis',
			'--queue=redis',
			'--mail=smtp',
			'--yes',
			'--no-docker',
		],
		installEnv,
	);
	const shop = join(root, 'shop');

	const settings = await Bun.file(join(shop, 'src/app.ts')).text();

	assert.match(settings, /frontend:\s*"react"/);
	assert.match(settings, /tenancy:\s*"rls"/);

	const accounts = await Bun.file(join(shop, 'src/config/auth.ts')).text();

	assert.match(accounts, /guards:\s*\["api",\s*"session"\]/);
	assert.match(accounts, /passkeys:\s*true/);
	assert.doesNotMatch(accounts, /(mfa|emailVerification):\s*false/);

	const environment = await Bun.file(join(shop, '.env.example')).text();

	for (const setting of ['CACHE_DRIVER=redis', 'QUEUE_DRIVER=redis', 'MAIL_DRIVER=smtp']) {
		assert.ok(environment.includes(setting), setting);
	}

	assert.equal(await Bun.file(join(shop, 'docker-compose.yml')).exists(), false);

	const candidates = await Bun.file(join(fixture.app, 'package.json')).json();

	const manifest = Bun.file(join(shop, 'package.json'));

	const project = await manifest.json();

	for (const name of Object.keys(project.dependencies).filter((name) =>
		name.startsWith('@getstrata/'),
	)) {
		const archive = candidates.dependencies[name];

		assert.match(archive, /^file:.*\.tgz$/);
		project.dependencies[name] = archive;
	}

	await Bun.write(manifest, JSON.stringify(project));
	run(shop, ['bun', 'install', '--prefer-offline'], installEnv);
	for (const name of ['core', 'bootstrap', 'cli']) {
		const installed = await Bun.file(
			join(shop, 'node_modules/@getstrata', name, 'package.json'),
		).json();

		const candidate = await Bun.file(
			join(repo, 'packages', `strata-${name}`, 'package.json'),
		).json();

		assert.equal(installed.version, candidate.version);
	}

	const sources = {
		'shop.ts.txt': 'src/modules/shop/index.ts',
		'0010_shop.ts.txt': 'src/db/migrations/0010_shop.ts',
		'shop.test.ts.txt': 'tests/shop.test.ts',
		'CatalogPage.tsx.txt': 'resources/js/Pages/Shop/Catalog.tsx',
		'PrepareReceipt.ts.txt': 'src/listeners/Shop/PrepareReceipt.ts',
	};

	const strata = ['bun', '--no-env-file', 'node_modules/@getstrata/cli/cli.ts'];

	run(shop, [...strata, 'make:event', 'OrderPlaced'], installEnv);
	run(
		shop,
		[...strata, 'make:listener', 'Shop/PrepareReceipt', '--event=order.placed', '--durable'],
		installEnv,
	);
	// The shop's module and test boot the application in process.
	writeComposition(shop);
	for (const [source, target] of Object.entries(sources)) {
		const destination = join(shop, target);

		await mkdir(dirname(destination), { recursive: true });
		await copyFile(join(repo, 'tests/fixtures/commercial', source), destination);
	}

	const mail = await startOwnedMailpit(
		(args) => run(repo, ['docker', ...args]),
		`commercial-${crypto.randomUUID()}`,
	);

	try {
		const env = {
			PATH: process.env.PATH,
			DATABASE_URL: fixture.runtimeUrl,
			API_PREFIX: '/api/v1',
			OPERATIONS_DATABASE_URL: fixture.operationsUrl,
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			APP_ENV: 'local',
			APP_KEY_PREFIX: prefix,
			TENANT_DEV_HEADERS: 'true',
			OTEL_SDK_DISABLED: 'true',
			SESSION_SECRET: crypto.randomUUID(),
			TOKEN_HASH_PEPPER: crypto.randomUUID(),
			SIGNED_URL_SECRET: crypto.randomUUID(),
			CACHE_DRIVER: 'redis',
			QUEUE_DRIVER: 'redis',
			MAIL_DRIVER: 'smtp',
			REDIS_URL: redisUrl,
			MAIL_HOST: '127.0.0.1',
			MAIL_PORT: String(mail.smtpPort),
			MAIL_SECURE: 'false',
			MAIL_ALLOW_INSECURE_LOCAL: 'true',
			MAIL_FROM: 'shop@example.test',
			MAIL_USERNAME: '',
			MAIL_PASSWORD: '',
			MAIL_API: `http://127.0.0.1:${mail.httpPort}`,
		};

		const migrationEnv = {
			...env,
			MIGRATION_DATABASE_URL: fixture.migrationUrl,
		};

		const migrate = ['bun', '--no-env-file', 'run', 'db:migrate'];

		run(shop, migrate, migrationEnv);
		const composition = ['src/app.ts', 'src/routes/api.ts'];

		const readComposition = () =>
			Promise.all(composition.map((path) => Bun.file(join(shop, path)).text()));

		const original = await readComposition();

		run(shop, [...strata, 'make:module', 'Promotion', '--rls'], env);
		run(shop, [...strata, 'make:command', 'CatalogStock'], env);
		await copyFile(
			join(repo, 'tests/fixtures/commercial/PromotionPolicy.ts.txt'),
			join(shop, 'src/modules/promotion/policies/PromotionPolicy.ts'),
		);
		await copyFile(
			join(repo, 'tests/fixtures/commercial/CatalogStockCommand.ts.txt'),
			join(shop, 'src/commands/CatalogStockCommand.ts'),
		);
		assert.deepEqual(await readComposition(), original);
		run(shop, migrate, migrationEnv);
		run(shop, [...strata, 'openapi:generate', '--sdk'], env);
		run(shop, [...strata, 'openapi:check', '--sdk'], env);
		run(
			shop,
			['bun', 'x', '--no-install', 'tsc', '--noEmit', '--noUnusedLocals', '--noUnusedParameters'],
			installEnv,
		);
		const { paths } = await Bun.file(join(shop, 'docs/openapi.json')).json();

		assert.ok(paths['/api/v1/products'].get);
		assert.ok(paths['/api/v1/promotions'].post);
		assert.ok(paths['/api/v1/promotions/{id}'].patch);
		run(shop, ['bun', '--no-env-file', 'test', 'tests/shop.test.ts'], {
			...env,
			SHOP_FIXTURE_SEED_URL: fixture.migrationUrl,
		});
		assert.match(run(shop, [...strata, 'catalog-stock', '1'], env), /Workspace 1 stock: 3\b/);
		assert.match(run(shop, [...strata, 'catalog-stock', '2'], env), /Workspace 2 stock: 8\b/);
		console.log(
			'Packed shop passed migrations, strict compilation, React storefront, OpenAPI SDK and workspace commands.',
		);
	} finally {
		await Promise.all([mail.close(), clearOwnedKeys()]);
	}
} finally {
	await fixture.close();
}
