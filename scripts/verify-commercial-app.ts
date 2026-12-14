import assert from 'node:assert/strict';
import { copyFile, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { RedisClient } from 'bun';

import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import { startOwnedMailpit } from '../tests/helpers/ownedMailpit';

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
	run(root, ['bun', 'install', '--prefer-offline']);
	run(root, [
		'bun',
		'node_modules/create-strata/dist/cli.js',
		'shop',
		'--api-tokens',
		'--passkeys',
		'--tenancy=rls',
		'--queue=redis',
		'--mail=smtp',
		'--yes',
		'--no-docker',
	]);
	const shop = join(root, 'shop');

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
	run(shop, ['bun', 'install', '--prefer-offline']);
	for (const name of ['src/shop.ts', 'src/db/migrations/0010_shop.ts', 'tests/shop.test.ts']) {
		await copyFile(
			join(repo, 'tests/fixtures/commercial', `${name.split('/').at(-1)}.txt`),
			join(shop, name),
		);
	}

	const api = Bun.file(join(shop, 'src/routes/api.ts'));

	const routes = await api.text();

	assert.ok(routes.includes('composeRouteMaps(authApiRoutes(context), passkeyRoutes(context))'));
	await Bun.write(
		api,
		'import { shopRoutes } from "../shop.ts";\n' +
			routes.replace(
				'composeRouteMaps(authApiRoutes(context), passkeyRoutes(context))',
				'composeRouteMaps(authApiRoutes(context), passkeyRoutes(context),shopRoutes(context))',
			),
	);
	run(shop, [
		'bun',
		'x',
		'--no-install',
		'tsc',
		'--noEmit',
		'--noUnusedLocals',
		'--noUnusedParameters',
	]);
	const mail = await startOwnedMailpit(
		(args) => run(repo, ['docker', ...args]),
		`commercial-${crypto.randomUUID()}`,
	);

	try {
		const env = {
			...process.env,
			DATABASE_URL: fixture.runtimeUrl,
			APP_DATABASE_URL: fixture.runtimeUrl,
			OPERATIONS_DATABASE_URL: fixture.operationsUrl,
			MIGRATION_DATABASE_URL: fixture.migrationUrl,
			APP_ENV: 'local',
			APP_KEY_PREFIX: prefix,
			FRONTEND_MODE: 'react',
			TENANCY_DRIVER: 'rls',
			AUTH_DEV_HEADERS: 'false',
			TENANT_DEV_HEADERS: 'true',
			SESSION_SECRET: crypto.randomUUID(),
			TOKEN_HASH_PEPPER: crypto.randomUUID(),
			SIGNED_URL_SECRET: crypto.randomUUID(),
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'redis',
			MAIL_DRIVER: 'smtp',
			MAIL_HOST: '127.0.0.1',
			MAIL_PORT: String(mail.smtpPort),
			MAIL_SECURE: 'false',
			MAIL_ALLOW_INSECURE_LOCAL: 'true',
			MAIL_FROM: 'shop@example.test',
			MAIL_USERNAME: '',
			MAIL_PASSWORD: '',
			MAIL_API: `http://127.0.0.1:${mail.httpPort}`,
		};

		run(shop, ['bun', 'test', 'tests/shop.test.ts'], env);
		console.log(
			'Commercial application passed strict compilation and installed HTTP, order, delivery and recovery checks.',
		);
	} finally {
		await Promise.all([mail.close(), clearOwnedKeys()]);
	}
} finally {
	await fixture.close();
}
