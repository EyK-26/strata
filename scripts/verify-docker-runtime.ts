import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { removeOwnedDockerContainers } from '../tests/helpers/ownedDockerContainers';

import { dockerProxyCaBuildArgs } from './docker-build-proxy-ca';

const root = join(import.meta.dir, '..');

// Validate an explicitly supplied trust file before allocating acceptance fixtures.
const proxyCaBuildArgs = dockerProxyCaBuildArgs();

const id = crypto.randomUUID().replaceAll('-', '');

const image = `strata-acceptance:${id}`;

const database = `strata-docker-db-${id}`;

const server = `strata-docker-http-${id}`;

const migration = `strata-docker-migrate-${id}`;

const redis = `strata-docker-redis-${id}`;

const networkName = `strata-docker-network-${id}`;

let networkCreated = false;

let edge: ReturnType<typeof Bun.serve> | undefined;

const redisPassword = crypto.randomUUID().replaceAll('-', '');

const ownerPassword = crypto.randomUUID().replaceAll('-', '');

const operationsPassword = crypto.randomUUID().replaceAll('-', '');

const secrets = Array.from({ length: 5 }, () => crypto.randomUUID().replaceAll('-', ''));

const [adminPassword, appPassword, session, pepper, metrics] = secrets as [
	string,
	string,
	string,
	string,
	string,
];

const encryptionKey =
	crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');

const scimToken = crypto.randomUUID() + crypto.randomUUID();

secrets.push(ownerPassword, encryptionKey, redisPassword, operationsPassword);
secrets.push(scimToken);
const directory = await mkdtemp(join(tmpdir(), 'strata-docker-'));

async function run(
	args: string[],
	timeout = 60000,
	expected = 0,
	environment: Record<string, string> = {},
	outputStream: 'stdout' | 'combined' = expected === 0 ? 'stdout' : 'combined',
	input?: string,
) {
	const child = Bun.spawn(args, {
		cwd: root,
		stdin: input === undefined ? 'ignore' : Buffer.from(input),
		env: { ...process.env, ...environment },
		stdout: 'pipe',
		stderr: 'pipe',
	});

	const timer = setTimeout(() => child.kill('SIGKILL'), timeout);

	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);

		if (code !== expected) {
			let diagnostic = `${stdout}\n${stderr}`.slice(-16000);

			for (const secret of secrets) {
				diagnostic = diagnostic.replaceAll(secret, '[redacted]');
			}

			throw new Error(`${args[0]} ${args[1]} exited ${code}, expected ${expected}: ${diagnostic}`);
		}

		// Successful commands may still emit diagnostics on stderr. Keep structured stdout parseable.
		let output = (outputStream === 'stdout' ? stdout : `${stdout}\n${stderr}`).trim();

		for (const secret of secrets) {
			output = output.replaceAll(secret, '[redacted]');
		}

		return output;
	} finally {
		clearTimeout(timer);
	}
}

try {
	const configEnv = {
		APP_ENV: 'production',
		APP_URL: 'https://docker-acceptance.example.test',
		POSTGRES_DB: 'docker_acceptance',
		OPERATIONS_DATABASE_URL: `postgresql://strata_operations:${operationsPassword}@postgres:5432/docker_acceptance`,
		POSTGRES_PASSWORD: adminPassword,
		STRATA_APP_PASSWORD: appPassword,
		REDIS_PASSWORD: redisPassword,
		SESSION_SECRET: session,
		TOKEN_HASH_PEPPER: pepper,
		METRICS_TOKEN: metrics,
		MAIL_DRIVER: 'log',
		MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
		CSRF_TARGET_ORIGIN: 'https://docker-acceptance.example.test',
		TRUSTED_PROXIES: '172.16.0.0/12',
	};

	for (const overlay of [false, true]) {
		const postgresUser = overlay ? 'postgres' : '';

		const files = [
			'-f',
			'docker-compose.prod.yml',
			...(overlay ? ['-f', 'docker-compose.staging.yml'] : []),
		];

		const config = JSON.parse(
			await run(
				[
					'docker',
					'compose',
					'--env-file',
					'/dev/null',
					...files,
					'--profile',
					'administration',
					'config',
					'--format',
					'json',
				],
				60000,
				0,
				{
					...configEnv,
					POSTGRES_USER: postgresUser,
					SHUTDOWN_TIMEOUT_MS: overlay ? '42000' : '',
					STOP_GRACE_PERIOD: overlay ? '47s' : '',
				},
			),
		);

		for (const service of ['app', 'worker']) {
			assert.equal(config.services[service].stop_grace_period, overlay ? '47s' : '35s');
			assert.equal(
				config.services[service].environment.SHUTDOWN_TIMEOUT_MS,
				overlay ? '42000' : '30000',
			);
			assert.equal(config.services[service].environment.MIGRATION_DATABASE_URL, undefined);
			assert.equal(
				new URL(config.services[service].environment.DATABASE_URL).username,
				'strata_app',
			);
			assert.equal(
				new URL(config.services[service].environment.OPERATIONS_DATABASE_URL).username,
				'strata_operations',
			);
			assert.ok(!config.services[service].command.includes('migrate'));
			assert.ok(!config.services[service].command.includes('seed'));
		}

		assert.equal(config.services.app.environment.CSRF_TARGET_ORIGIN, configEnv.CSRF_TARGET_ORIGIN);
		assert.equal(config.services.app.environment.TRUSTED_PROXIES, configEnv.TRUSTED_PROXIES);
		assert.equal(config.services.postgres.environment.POSTGRES_USER, postgresUser || 'app');
		assert.equal(
			new URL(config.services.migrate.environment.MIGRATION_DATABASE_URL).username,
			config.services.postgres.environment.POSTGRES_USER,
		);
		assert.ok(config.services.migrate.command.includes('migrate'));
	}

	console.log('Building generated candidate acceptance image...');
	await run(
		['docker', 'build', ...proxyCaBuildArgs, '--target', 'release', '-t', image, '.'],
		240000,
	);
	const imageConfig = JSON.parse(
		await run(['docker', 'image', 'inspect', image, '--format', '{{json .Config}}']),
	) as { Env?: string[] };

	assert.ok(
		!(imageConfig.Env ?? []).some(
			(value) =>
				value.startsWith('NODE_EXTRA_CA_CERTS=') || value.startsWith('STRATA_DOCKER_PROXY_CA='),
		),
		'Build-only CA configuration must not persist in the release image',
	);
	await run(['docker', 'network', 'create', networkName]);
	networkCreated = true;
	await run([
		'docker',
		'run',
		'-d',
		'--name',
		redis,
		'--network',
		networkName,
		'redis:8.12-alpine',
		'redis-server',
		'--requirepass',
		redisPassword,
	]);
	const postgresEnv = join(directory, 'postgres.env');

	await writeFile(postgresEnv, `POSTGRES_PASSWORD=${adminPassword}\n`, { mode: 0o600 });
	await run([
		'docker',
		'run',
		'-d',
		'--name',
		database,
		'--network',
		networkName,
		'--env-file',
		postgresEnv,
		'postgres:19.0',
	]);
	let ready = false;

	for (let attempt = 0; attempt < 60; attempt++) {
		const child = Bun.spawn(
			['docker', 'exec', database, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
			{
				stdout: 'ignore',
				stderr: 'ignore',
			},
		);

		if ((await child.exited) === 0) {
			ready = true;
			break;
		}

		await Bun.sleep(500);
	}

	assert.ok(ready, 'Owned Postgres must become ready');
	const runtime = `postgresql://strata_app:${appPassword}@${database}:5432/docker_acceptance`;

	const common = {
		DATABASE_URL: runtime,
		APP_DATABASE_URL: runtime,
		OPERATIONS_DATABASE_URL: `postgresql://strata_operations:${operationsPassword}@${database}:5432/docker_acceptance`,
		APP_NAME: 'Strata acceptance',
		APP_KEY_PREFIX: `docker_${id}`,
		APP_URL: 'https://docker-acceptance.example.test',
		API_PREFIX: '/api/v1',
		PORT: '3000',
		FRONTEND_MODE: 'react',
		TENANCY_DRIVER: 'rls',
		AUTH_DEV_HEADERS: 'false',
		CACHE_DRIVER: 'redis',
		QUEUE_DRIVER: 'redis',
		STORAGE_DRIVER: 'local',
		MAIL_DRIVER: 'log',
		MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
		REDIS_URL: `redis://:${redisPassword}@${redis}:6379`,
		SESSION_SECRET: session,
		TOKEN_HASH_PEPPER: pepper,
		API_TOKEN_DEFAULT_EXPIRY_DAYS: '30',
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			version: 2,
			activeKeyId: 'fixture',
			encryptionKeys: { fixture: encryptionKey },
			lookupKey: Buffer.alloc(32, 241).toString('hex'),
		}),
		METRICS_TOKEN: metrics,
		// The enterprise example selects SCIM, which production refuses to boot without a token for.
		SCIM_BEARER_TOKEN: scimToken,
	};

	const envText = (values: Record<string, string>) =>
		Object.entries(values)
			.map(([k, v]) => `${k}=${v}\n`)
			.join('');

	const migrateEnv = join(directory, 'migrate.env'),
		runtimeEnv = join(directory, 'runtime.env');

	const productionMigrationEnv = join(directory, 'production-migration.env');

	// Local role provisioning runs on the database container's own loopback interface.
	const local = runtime.replace(database, '127.0.0.1');

	await writeFile(
		migrateEnv,
		envText({
			...common,
			DATABASE_URL: local,
			APP_DATABASE_URL: local,
			OPERATIONS_DATABASE_URL: common.OPERATIONS_DATABASE_URL.replace(database, '127.0.0.1'),
			APP_ENV: 'local',
			NODE_ENV: 'development',
			STRATA_APP_PASSWORD: appPassword,
			MIGRATION_DATABASE_URL: `postgresql://postgres:${adminPassword}@127.0.0.1:5432/postgres`,
		}),
		{ mode: 0o600 },
	);
	await writeFile(runtimeEnv, envText({ ...common, APP_ENV: 'production', APP_DEBUG: 'false' }), {
		mode: 0o600,
	});
	await writeFile(
		productionMigrationEnv,
		envText({
			...common,
			APP_ENV: 'production',
			NODE_ENV: 'production',
			STRATA_APP_PASSWORD: appPassword,
			MIGRATION_DATABASE_URL: `postgresql://app_owner:${ownerPassword}@${database}:5432/docker_acceptance`,
		}),
		{ mode: 0o600 },
	);
	const cli = ['bun', 'node_modules/@getstrata/cli/cli.ts'];

	const productionMigration = [
		'docker',
		'run',
		'--rm',
		'--name',
		migration,
		'--network',
		networkName,
		'--env-file',
		productionMigrationEnv,
		image,
		...cli,
		'migrate',
	];

	// Production migration runs as a schema owner without cluster administration rights.
	const administer = (sql: string) =>
		run(
			['docker', 'exec', '-i', database, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt'],
			60000,
			0,
			{},
			'stdout',
			sql,
		);

	await administer(`
CREATE ROLE app_owner LOGIN PASSWORD '${ownerPassword}';
CREATE ROLE strata_app LOGIN NOINHERIT PASSWORD '${appPassword}';
CREATE ROLE strata_operations LOGIN NOINHERIT BYPASSRLS PASSWORD '${operationsPassword}';
CREATE DATABASE docker_acceptance OWNER app_owner TEMPLATE template0;
REVOKE ALL ON DATABASE docker_acceptance FROM PUBLIC;
GRANT CONNECT ON DATABASE docker_acceptance TO strata_app, strata_operations;
`);
	await run(productionMigration);
	assert.equal(
		await administer(`\\connect docker_acceptance
SELECT has_table_privilege('strata_app', 'sessions', 'SELECT')
   AND NOT has_table_privilege('strata_app', 'tenant', 'SELECT');
`),
		't',
	);
	const refusedSeed = await run([...productionMigration, '--seed'], 60000, 1);

	assert.match(refusedSeed, /Demo seeding is disabled in production and staging/);
	await run([
		'docker',
		'run',
		'--rm',
		'--name',
		migration,
		'--network',
		`container:${database}`,
		'--env-file',
		migrateEnv,
		image,
		...cli,
		'migrate',
		'--seed',
	]);
	await run([
		'docker',
		'run',
		'--rm',
		'--name',
		migration,
		'--network',
		`container:${database}`,
		'--env-file',
		migrateEnv,
		image,
		...cli,
		'migrate',
	]);
	await run([
		'docker',
		'run',
		'-d',
		'--name',
		server,
		'--network',
		networkName,
		'--env-file',
		runtimeEnv,
		'-p',
		'127.0.0.1::3000',
		image,
	]);
	const binding = JSON.parse(
		await run([
			'docker',
			'inspect',
			server,
			'--format',
			'{{json (index .NetworkSettings.Ports "3000/tcp")}}',
		]),
	);

	const port = binding[0]?.HostPort;

	assert.ok(port, 'Docker must publish its actual HTTP port');
	const base = `http://127.0.0.1:${port}`;

	ready = false;
	let lastReadiness = '';

	for (let attempt = 0; attempt < 60; attempt++) {
		try {
			const response = await fetch(`${base}/ready`, { signal: AbortSignal.timeout(1000) });

			lastReadiness = `${response.status}: ${await response.text()}`;

			if (response.ok) {
				ready = true;
				break;
			}
		} catch (error) {
			lastReadiness = error instanceof Error ? error.message : String(error);
		}
		const running = await run(['docker', 'inspect', server, '--format', '{{.State.Running}}']);

		if (running !== 'true') {
			break;
		}

		await Bun.sleep(500);
	}

	if (!ready) {
		const logs = await run(['docker', 'logs', server], 60000, 0, {}, 'combined');

		throw new Error(
			`Production image did not become ready (${lastReadiness}): ${logs}; health=${await run(['docker', 'inspect', server, '--format', '{{json .State.Health}}'])}`,
		);
	}

	// Production RLS accepts only the configured virtual host. Unknown and untrusted
	// forwarded hosts must stay denied, including through Docker's loopback port.
	assert.equal((await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) })).status, 403);
	assert.equal(
		(
			await fetch(`${base}/login`, {
				headers: { 'x-forwarded-host': 'docker-acceptance.example.test' },
				signal: AbortSignal.timeout(5000),
			})
		).status,
		403,
	);
	// A loopback-only test edge supplies the approved authority without changing DNS,
	// generated tenant policy, the application, or either existing smoke script.
	edge = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			if (request.method !== 'GET' && request.method !== 'HEAD') {
				return new Response(null, { status: 405 });
			}

			const url = new URL(request.url);

			const headers = new Headers(request.headers);

			headers.set('host', 'docker-acceptance.example.test');
			headers.delete('x-forwarded-host');

			return fetch(`${base}${url.pathname}${url.search}`, {
				method: request.method,
				headers,
				redirect: 'manual',
				signal: AbortSignal.timeout(5000),
			});
		},
	});
	const publicBase = edge.url.toString().replace(/\/$/, '');

	for (const script of ['scripts/smoke-test.ts', 'scripts/smoke-webview.ts']) {
		const child = Bun.spawn(['bun', script], {
			cwd: root,
			env: { ...process.env, BASE_URL: publicBase, METRICS_TOKEN: metrics, APP_ENV: 'production' },
			stdout: 'inherit',
			stderr: 'inherit',
			timeout: 60000,
			killSignal: 'SIGTERM',
		});

		assert.equal(await child.exited, 0, `Unchanged ${script} must pass against Docker`);
	}

	assert.equal((await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(5000) })).status, 404);
	for (const file of ['docker-compose.yml', 'docker-compose.prod.yml']) {
		const config = JSON.parse(
			await run(
				['docker', 'compose', '--env-file', '/dev/null', '-f', file, 'config', '--format', 'json'],
				60000,
				0,
				configEnv,
			),
		);

		const health = config.services.redis.healthcheck.test;

		assert.equal(health[0], 'CMD-SHELL');
		const args = [
			'docker',
			'exec',
			'--env',
			'REDIS_PASSWORD',
			redis,
			'sh',
			'-c',
			health[1].replaceAll('$$', '$'),
		];

		await run(args, 60000, 0, { REDIS_PASSWORD: redisPassword });
		await run(args, 60000, 1, { REDIS_PASSWORD: 'wrong-password-for-healthcheck' });
	}

	assert.equal(
		(await fetch(`${publicBase}/api/v1/auth/csrf`, { signal: AbortSignal.timeout(5000) })).status,
		200,
	);
	const probe = await run([
		'docker',
		'exec',
		server,
		'bun',
		'-e',
		`
    if (process.env.MIGRATION_DATABASE_URL) throw new Error("HTTP inherited admin credentials");
    if (process.env.NODE_EXTRA_CA_CERTS || process.env.STRATA_DOCKER_PROXY_CA) throw new Error("Build-only CA configuration leaked into runtime");
    if (await Bun.file("/run/secrets/proxy_ca").exists()) throw new Error("Build-only CA secret copied into release image");
    if ((await import("node:fs")).existsSync("/workspace/apps") || (await import("node:fs")).existsSync("/app/apps")) throw new Error("A workspace apps/ directory was copied into the image");
    const { access, constants } = await import("node:fs/promises");
    if (await access("/app/package.json", constants.W_OK).then(() => true, () => false)) throw new Error("Application files are writable by the runtime user");
    await access("/app/storage", constants.W_OK);
    const db = new Bun.SQL({url:process.env.DATABASE_URL,database:decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1))});
    console.log(JSON.stringify(await db.unsafe("SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")));
    await db.close();`,
	]);

	assert.deepEqual(JSON.parse(probe), [
		{ rolname: 'strata_app', rolsuper: false, rolbypassrls: false },
	]);
	await run(['docker', 'stop', '--time', '5', redis]);
	const deadline = AbortSignal.timeout(5000);

	for (;;) {
		const response = await fetch(`${base}/ready`, { signal: deadline });

		assert.equal(response.headers.get('cache-control'), 'no-store');
		await response.body?.cancel();

		if (response.status === 503) {
			break;
		}

		assert.equal(response.status, 200, 'Only the last healthy probe can precede degradation');
		await Bun.sleep(50);
	}

	await run(['docker', 'start', redis]);
	let recovered = false;

	for (let attempt = 0; attempt < 30; attempt++) {
		const response = await fetch(`${base}/ready`, { signal: AbortSignal.timeout(5000) });

		if (response.status === 200) {
			recovered = true;
			break;
		}

		await Bun.sleep(500);
	}

	assert.ok(recovered, 'Readiness must recover after owned Redis restarts');
	let healthy = false;

	for (let attempt = 0; attempt < 20; attempt++) {
		if (
			(await run(['docker', 'inspect', server, '--format', '{{.State.Health.Status}}'])) ===
			'healthy'
		) {
			healthy = true;
			break;
		}

		await Bun.sleep(500);
	}

	assert.ok(healthy, 'Docker HEALTHCHECK must execute successfully');
	await run(['docker', 'stop', '--time', '15', server]);
	const state = JSON.parse(await run(['docker', 'inspect', server, '--format', '{{json .State}}']));

	assert.equal(state.ExitCode, 0, 'Native CLI must drain and exit cleanly');
	assert.equal(state.OOMKilled, false);
	console.log(
		'Generated Docker acceptance passed: explicit migration/seed, production restricted-role boot, HTTP/metrics/CSRF and graceful shutdown.',
	);
} finally {
	edge?.stop(true);
	try {
		// Only resources named by this invocation are removed, including failed setup.
		await removeOwnedDockerContainers(run, [server, migration, database, redis]);
	} finally {
		try {
			const found = await run(['docker', 'image', 'ls', '-q', image]);

			if (found) {
				await run(['docker', 'image', 'rm', '-f', image]);
			}
		} finally {
			try {
				if (networkCreated) {
					await run(['docker', 'network', 'rm', networkName]);
				}
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	}
}
