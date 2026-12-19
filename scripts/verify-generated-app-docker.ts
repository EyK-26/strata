/**
 * Builds a GENERATED app's Dockerfile and runs its Compose `prod` profile the way its README
 * says: services up, `migrate` as a one-off with `.env.migrate`, `secrets:check` with the
 * production file, then `app`; `/health` and the guest pages answer, a restart keeps serving,
 * and a second migrate finds nothing to do. The app installs this checkout's packed packages.
 * `--prefix=NAME-` prefixes the owned Compose project (default `strata-`).
 */
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { dockerImageName } from '../packages/strata-starter/src/renderDocker.ts';

import { candidatePackage } from './candidate-packages';
import { dockerProxyCaBuildArgs } from './docker-build-proxy-ca';

const root = join(import.meta.dir, '..');

// Validate an explicitly supplied trust file before allocating fixtures.
const proxyCaBuildArgs = dockerProxyCaBuildArgs();

const prefix = process.argv.find((arg) => arg.startsWith('--prefix='))?.slice(9) ?? 'strata-';

assert.match(prefix, /^[a-z][a-z0-9-]*$/, '--prefix must be lowercase letters, digits and dashes');
const id = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

const appName = `gendocker${id}`;

const project = `${prefix}gendocker-${id}`;

const image = `${dockerImageName(appName)}:local`;

const host = 'gendocker.example.test';

const random = () =>
	crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');

const postgresPassword = random();

const ownerPassword = random();

const appPassword = random();

const redisPassword = random();

const operationsPassword = random();

const secrets = [postgresPassword, ownerPassword, appPassword, redisPassword, operationsPassword];

const directory = await mkdtemp(join(tmpdir(), 'strata-generated-docker-'));

const app = join(directory, appName);

// Compose interpolates these; the caller's own POSTGRES_PASSWORD or ports never leak in.
const composeEnvironment = {
	PATH: process.env.PATH ?? '',
	HOME: process.env.HOME ?? directory,
	...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
	COMPOSE_PROFILES: '',
	POSTGRES_PASSWORD: postgresPassword,
	REDIS_PASSWORD: redisPassword,
};

function redact(text: string): string {
	let output = text;

	for (const secret of secrets) {
		output = output.replaceAll(secret, '[redacted]');
	}

	return output;
}

async function run(
	command: string[],
	options: {
		cwd?: string;
		timeout?: number;
		env?: Record<string, string | undefined>;
		stdin?: string;
	} = {},
): Promise<string> {
	const child = Bun.spawn(command, {
		cwd: options.cwd ?? app,
		stdin: options.stdin === undefined ? 'ignore' : new Blob([options.stdin]),
		env: options.env ?? composeEnvironment,
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: options.timeout ?? 120000,
		killSignal: 'SIGKILL',
	});

	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	if (code !== 0) {
		throw new Error(
			`${command.slice(0, 5).join(' ')} exited ${code}:\n${redact(`${stdout}\n${stderr}`).slice(-12000)}`,
		);
	}

	return redact(stdout.trim());
}

const composeFiles = ['-f', 'docker-compose.yml', '-f', 'acceptance-ports.yml'];

function compose(args: string[], timeout = 240000, stdin?: string): Promise<string> {
	return run(['docker', 'compose', '-p', project, ...composeFiles, '--profile', 'prod', ...args], {
		timeout,
		...(stdin === undefined ? {} : { stdin }),
	});
}

async function composeLogs(): Promise<string> {
	try {
		return await compose(['logs', '--no-color', '--tail=60'], 30000);
	} catch {
		return 'Compose logs could not be collected.';
	}
}

/** Replace one `KEY=value` line of a dotenv file, failing when the key is absent. */
function setting(content: string, key: string, value: string): string {
	const pattern = new RegExp(`^${key}=.*$`, 'm');

	assert.match(content, pattern, `.env lacks ${key}`);

	return content.replace(pattern, `${key}=${value}`);
}

async function get(port: string, path: string): Promise<Response> {
	return fetch(`http://127.0.0.1:${port}${path}`, {
		headers: { host },
		redirect: 'manual',
		signal: AbortSignal.timeout(5000),
	});
}

let composeStarted = false;

let imageBuilt = false;

async function cleanup(): Promise<void> {
	const failures: unknown[] = [];

	if (composeStarted) {
		try {
			await compose(['down', '--volumes', '--remove-orphans'], 120000);
		} catch (error) {
			failures.push(error);
		}
	}

	if (imageBuilt) {
		try {
			await run(['docker', 'image', 'rm', '--force', image], { cwd: directory, timeout: 60000 });
		} catch (error) {
			failures.push(error);
		}
	}

	if (failures.length > 0) {
		throw new AggregateError(failures, `Owned Docker cleanup failed; files kept at ${directory}`);
	}

	await rm(directory, { recursive: true, force: true });
}

let cleanupPromise: Promise<void> | undefined;

const terminate = () => {
	cleanupPromise ??= cleanup();
	void cleanupPromise.then(
		() => process.exit(143),
		() => process.exit(1),
	);
};

process.once('SIGTERM', terminate);

try {
	await run(
		[
			process.execPath,
			join(root, 'packages/strata-starter/cli.ts'),
			appName,
			'--frontend=react',
			'--tenancy=rls',
			'--registration',
			'--docker-services=postgres,redis',
			'--cache=redis',
			'--queue=redis',
			'--mail=log',
			'--yes',
		],
		{ cwd: directory, env: { ...process.env, COMPOSE_PROFILES: '' } },
	);

	// Install this checkout's packages. The Dockerfile copies only package.json and bun.lock
	// before installing, so the tarballs join that layer in this fixture alone.
	const vendor = join(app, 'vendor');

	await mkdir(vendor);
	const manifestPath = join(app, 'package.json');

	const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
		dependencies: Record<string, string>;
	};

	for (const part of ['core', 'bootstrap', 'cli'] as const) {
		const tarball = await candidatePackage(part, vendor);

		if (!tarball.startsWith(`${vendor}/`)) {
			await copyFile(tarball, join(vendor, basename(tarball)));
		}

		manifest.dependencies[`@getstrata/${part}`] = `file:./vendor/${basename(tarball)}`;
	}

	await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	const dockerfilePath = join(app, 'Dockerfile');

	const dockerfile = await readFile(dockerfilePath, 'utf8');

	assert.ok(dockerfile.includes('COPY package.json bun.lock ./\n'));
	await writeFile(
		dockerfilePath,
		dockerfile.replace(
			'COPY package.json bun.lock ./\n',
			'COPY package.json bun.lock ./\nCOPY vendor ./vendor\n',
		),
	);
	await run([process.execPath, 'install'], { env: { ...process.env }, timeout: 180000 });

	// Only host ports are isolated here; the generated services stay as they are.
	await writeFile(
		join(app, 'acceptance-ports.yml'),
		[
			'services:',
			'  postgres:',
			'    ports: !override []',
			'  redis:',
			'    ports: !override []',
			'  app:',
			'    ports: !override',
			'      - "127.0.0.1::3000"',
			'',
		].join('\n'),
	);

	// Production settings, from the generated .env: fresh secrets, the in-network hosts and
	// the passwords this stack uses. The migration credentials live only in .env.migrate.
	const local = await readFile(join(app, '.env'), 'utf8');

	const databaseName = 'acceptance';

	// Test databases and the Compose service's own password stay out of app containers.
	let production = local.replace(/^(?:TEST_\w+|REDIS_PASSWORD|MIGRATION_DATABASE_URL)=.*\n/gm, '');

	production = setting(production, 'APP_URL', `https://${host}`);
	production = setting(
		production,
		'DATABASE_URL',
		`postgresql://app_runtime:${appPassword}@postgres:5432/${databaseName}`,
	);
	production = setting(
		production,
		'OPERATIONS_DATABASE_URL',
		`postgresql://app_operations:${operationsPassword}@postgres:5432/${databaseName}`,
	);
	production = setting(production, 'REDIS_URL', `redis://:${redisPassword}@redis:6379`);
	production = `${production.trimEnd()}\nAPP_ENV=production\nMAIL_ALLOW_LOG_IN_PRODUCTION=true\n`;
	await writeFile(join(app, '.env.production'), production, { mode: 0o600 });
	await writeFile(
		join(app, '.env.migrate'),
		`MIGRATION_DATABASE_URL=postgresql://app_owner:${ownerPassword}@postgres:5432/${databaseName}\n`,
		{ mode: 0o600 },
	);

	// The prod profile needs both files; plain `docker compose up` does not.
	const compiled = JSON.parse(
		await run([
			'docker',
			'compose',
			'-p',
			project,
			'--profile',
			'prod',
			'config',
			'--format',
			'json',
		]),
	) as { services: Record<string, { image?: string; ports?: unknown[] }> };

	assert.equal(compiled.services.app?.image, image);
	assert.equal(compiled.services.migrate?.image, image);
	await run(['docker', 'build', ...proxyCaBuildArgs, '-t', image, '.'], { timeout: 600000 });
	imageBuilt = true;
	composeStarted = true;

	try {
		await compose(['up', '-d', '--wait', '--wait-timeout', '180', 'postgres', 'redis']);
		// Keep the development init script and logins separate from the deployment.
		const administer = (target: string, sql: string) =>
			compose(
				[
					'exec',
					'-T',
					'postgres',
					'psql',
					'-U',
					'postgres',
					'-d',
					target,
					'-v',
					'ON_ERROR_STOP=1',
					'-tA',
					'-q',
				],
				60000,
				sql,
			);

		await administer(
			'postgres',
			`
CREATE ROLE app_owner LOGIN PASSWORD '${ownerPassword}';
CREATE ROLE app_runtime LOGIN NOINHERIT PASSWORD '${appPassword}';
CREATE ROLE app_operations LOGIN NOINHERIT BYPASSRLS PASSWORD '${operationsPassword}';
CREATE DATABASE acceptance OWNER app_owner TEMPLATE template0;
REVOKE ALL ON DATABASE acceptance FROM PUBLIC;
GRANT CONNECT ON DATABASE acceptance TO app_runtime, app_operations;
`,
		);
		const migrated = await compose(['run', '--rm', 'migrate']);

		assert.match(migrated, /Applied \d+ migration\(s\)\./);
		// Production never seeds a workspace. Apply only the enabled operations grants.
		const workspace = await administer(
			databaseName,
			`
GRANT USAGE ON SCHEMA public TO app_operations;
GRANT SELECT (id, slug, status) ON tenant TO app_operations;
GRANT SELECT, INSERT, DELETE ON failed_job TO app_operations;
GRANT USAGE ON failed_job_id_seq TO app_operations;
INSERT INTO tenant (slug) VALUES ('default') RETURNING id;
`,
		);

		assert.equal(workspace.trim(), '1');

		// The separate production migration must leave both generated development logins usable.
		for (const key of ['DATABASE_URL', 'OPERATIONS_DATABASE_URL']) {
			const url = new URL(new RegExp(`^${key}=(.*)$`, 'm').exec(local)?.[1] ?? '');

			url.host = '127.0.0.1:5432';
			const connected = await administer(
				'postgres',
				`\\connect ${url.href}
SELECT current_user, current_database();
`,
			);

			assert.equal(connected.trim(), `${url.username}|${url.pathname.slice(1)}`);
		}

		await compose([
			'run',
			'--rm',
			'--no-deps',
			'app',
			'bun',
			'./node_modules/.bin/strata',
			'secrets:check',
		]);
		await compose(['up', '-d', '--no-build', '--wait', '--wait-timeout', '180', 'app']);
	} catch (error) {
		throw new Error(`Generated stack failed to start.\n${await composeLogs()}`, { cause: error });
	}

	const port = (await compose(['port', 'app', '3000'])).split(':').at(-1) ?? '';

	assert.match(port, /^\d+$/);

	for (const path of ['/health', '/', '/login', '/register']) {
		const response = await get(port, path);

		assert.equal(response.status, 200, `${path} answered ${response.status}`);
	}

	const other = await fetch(`http://127.0.0.1:${port}/login`, {
		headers: { host: 'unlisted.example.test' },
		redirect: 'manual',
		signal: AbortSignal.timeout(5000),
	});

	assert.equal(other.status, 403, 'a guest on a hostname createPublicTenancy does not map');

	await compose(['restart', 'app']);
	await compose(['up', '-d', '--no-build', '--wait', '--wait-timeout', '180', 'app']);
	const restartedPort = (await compose(['port', 'app', '3000'])).split(':').at(-1) ?? '';

	assert.equal((await get(restartedPort, '/health')).status, 200, '/health after restart');
	assert.equal((await get(restartedPort, '/login')).status, 200, '/login after restart');
	assert.equal(await compose(['run', '--rm', 'migrate']), 'No pending migrations.');
	console.log(
		'PASS generated Docker image: prod profile migrate, secrets:check, health and guest pages, restart',
	);
} finally {
	process.removeListener('SIGTERM', terminate);
	cleanupPromise ??= cleanup();
	await cleanupPromise;
}
