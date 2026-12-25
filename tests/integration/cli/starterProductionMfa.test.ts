import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { writeComposition } from '../../../scripts/generated-app';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';
import { installGeneratedAppDependencies, repoRoot } from '../../unit/cli/helpers';

const adminSource = process.env.MIGRATION_DATABASE_URL;

/** The app's own `.env.example`, with production values for what it says to replace. */
async function productionEnvironment(app: string): Promise<Record<string, string>> {
	const documented = Object.fromEntries(
		(await readFile(join(app, '.env.example'), 'utf8'))
			.split('\n')
			.filter((line) => /^[A-Z_]+=/.test(line))
			.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
	);

	for (const [name, value] of Object.entries(documented)) {
		if (value.includes('change-me') && !name.endsWith('DATABASE_URL')) {
			documented[name] = randomBytes(36).toString('base64url');
		}

		// Migration and test database logins are not part of the serving process.
		if (name === 'MIGRATION_DATABASE_URL' || name.startsWith('TEST_')) {
			delete documented[name];
		}
	}

	return {
		...documented,
		PATH: process.env.PATH ?? '',
		HOME: process.env.HOME ?? '',
		APP_ENV: 'production',
		APP_URL: 'https://app.example.test',
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(randomBytes(32).toString('hex')),
		MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
	};
}

async function run(app: string, command: string[], env: Record<string, string>): Promise<void> {
	const child = Bun.spawn([process.execPath, ...command], {
		cwd: app,
		env,
		stdout: 'pipe',
		stderr: 'pipe',
	});

	const [output, errors, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	if (code !== 0) {
		throw new Error(`${command.join(' ')} exited ${code}\n${errors}\n${output.slice(-4000)}`);
	}
}

/**
 * Runs inside the generated app. A token client keeps no cookies; a browser client keeps them.
 * `setSystemTime` moves the server's clock, which shares this process.
 */
const journey = `
import assert from 'node:assert/strict';
import { generateTotp } from '@getstrata/core/security/totp';
import { SQL } from 'bun';
import { setSystemTime } from 'bun:test';
import { bootstrapApp } from './src/composition.ts';

const [mode, adminUrl] = process.argv.slice(2);
const boot = await bootstrapApp({ mode: 'http', server: { port: 0, native: { hostname: '127.0.0.1' } } });
const admin = new SQL(adminUrl);
const origin = 'http://127.0.0.1:' + boot.server.port;
const jar = new Map();

async function send(path, { body, headers = {}, cookies = mode !== 'token' } = {}) {
	const csrf = [...jar].find(([name]) => name.includes('csrf'))?.[1];
	const response = await fetch(origin + path, {
		method: body === undefined ? 'GET' : 'POST',
		headers: {
			accept: 'application/json',
			...(body === undefined ? {} : { 'content-type': 'application/json' }),
			...(cookies ? { origin: process.env.APP_URL, cookie: [...jar].map((pair) => pair.join('=')).join('; ') } : {}),
			...(cookies && csrf ? { 'x-csrf-token': decodeURIComponent(csrf) } : {}),
			...headers,
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const set = response.headers.getSetCookie();
	if (cookies) {
		for (const value of set) {
			const pair = value.split(';')[0];
			const at = pair.indexOf('=');
			if (/max-age=0/i.test(value)) jar.delete(pair.slice(0, at));
			else jar.set(pair.slice(0, at), pair.slice(at + 1));
		}
	}
	const text = await response.text();
	return { status: response.status, set, text, json: text.startsWith('{') ? JSON.parse(text) : {} };
}

async function expectStatus(status, path, options) {
	const answer = await send(path, options);
	assert.equal(answer.status, status, path + ' ' + answer.text);
	return answer;
}

try {
	const account = { email: 'owner@example.test', password: 'Production!Fixture42' };
	if (mode !== 'token') await expectStatus(200, '/api/v1/auth/csrf');
	await expectStatus(201, '/api/v1/auth/register', { body: { name: 'Owner', ...account } });
	await admin\`UPDATE users SET email_verified_at = NOW()\`;

	if (mode === 'token') {
		const signIn = async () => (await expectStatus(200, '/api/v1/auth/login', { body: account })).json.token;
		const first = { authorization: 'Bearer ' + (await signIn()) };
		const second = { authorization: 'Bearer ' + (await signIn()) };
		await expectStatus(423, '/api/v1/auth/mfa', { headers: first });

		const confirmed = await expectStatus(200, '/api/v1/auth/confirm-password', {
			headers: first,
			body: { password: account.password },
		});
		assert.deepEqual(confirmed.set, []);
		const { confirmation, expiresAt } = confirmed.json;
		const lifetime = Date.parse(expiresAt) - Date.now();
		assert.ok(lifetime > 10_700_000 && lifetime <= 10_800_000, expiresAt);
		const proven = { ...first, 'x-password-confirmation': confirmation };

		await expectStatus(423, '/api/v1/auth/mfa', { headers: { ...second, 'x-password-confirmation': confirmation } });
		await expectStatus(423, '/api/v1/auth/mfa', { headers: { ...first, 'x-confirmation': confirmation } });
		await expectStatus(423, '/api/v1/auth/mfa', { headers: { ...first, cookie: 'strata_password_confirmed=' + confirmation } });
		setSystemTime(new Date(Date.parse(expiresAt) + 1000));
		await expectStatus(423, '/api/v1/auth/mfa', { headers: proven });
		setSystemTime();

		const setup = await expectStatus(200, '/api/v1/auth/mfa', { headers: proven });
		assert.deepEqual(setup.set, []);
		const body = { setupToken: setup.json.setupToken, code: generateTotp(setup.json.secret) };
		await expectStatus(423, '/api/v1/auth/mfa', { headers: first, body });
		const enrolled = await expectStatus(200, '/api/v1/auth/mfa', { headers: proven, body });
		assert.ok(enrolled.json.recoveryCodes.length > 0 && enrolled.json.token);
	} else {
		await expectStatus(200, '/api/v1/auth/login', { body: account });
		await expectStatus(200, '/api/v1/auth/csrf');
		await expectStatus(423, '/api/v1/auth/mfa');
		await expectStatus(200, '/api/v1/auth/confirm-password', { body: { password: account.password } });
		const setup = await expectStatus(200, '/api/v1/auth/mfa');
		const reloaded = await expectStatus(200, '/api/v1/auth/mfa');
		assert.equal(reloaded.json.secret, setup.json.secret);
		const enrolled = await expectStatus(200, '/api/v1/auth/mfa', {
			body: { setupToken: setup.json.setupToken, code: generateTotp(setup.json.secret) },
		});
		assert.ok(enrolled.json.recoveryCodes.length > 0);
	}
} finally {
	await admin.close();
	await boot.context.dispose();
}
process.exit(0);
`;

for (const mode of ['token', 'cookie', 'cookie-token']) {
	test.skipIf(!adminSource)(
		`a production ${mode} app enrolls MFA with only the documented variables`,
		async () => {
			const root = await mkdtemp(join(tmpdir(), 'strata-production-mfa-'));

			const app = join(root, 'app');

			const name = `production_mfa_${crypto.randomUUID().replaceAll('-', '')}`;

			const control = new SQL(postgresUrlOptions(adminSource ?? ''));

			try {
				generateProject({
					projectName: 'app',
					targetDir: app,
					layers: fixtureLayers(
						parseFixtureArgs([
							'app',
							'--frontend=api',
							`--auth=${mode}`,
							'--tenancy=none',
							'--mfa',
							'--email-verification',
							'--registration',
							'--yes',
						]),
					),
					templateRoot: resolveTemplateRoot(),
				});
				writeComposition(app);
				const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

				for (const part of ['core', 'bootstrap', 'cli']) {
					manifest.dependencies[`@getstrata/${part}`] =
						`file:${join(repoRoot, `packages/strata-${part}`)}`;
				}

				await writeFile(join(app, 'package.json'), JSON.stringify(manifest));
				installGeneratedAppDependencies(app);

				await control.unsafe(`CREATE DATABASE ${name}`);
				// Production boot refuses the development logins' placeholder passwords.
				const login = async (role: string, attributes: string) => {
					const url = new URL(adminSource ?? '');

					url.username = role;
					url.password = randomBytes(24).toString('hex');
					url.pathname = `/${name}`;
					await control.unsafe(
						`CREATE ROLE ${role} LOGIN ${attributes} PASSWORD '${url.password}'`,
					);

					return url;
				};

				const administrator = await login(`${name}_owner`, 'SUPERUSER');

				const runtime = await login(name, 'NOSUPERUSER NOBYPASSRLS');

				const env = { ...(await productionEnvironment(app)), DATABASE_URL: runtime.href };

				await run(app, ['run', 'db:migrate'], {
					...env,
					MIGRATION_DATABASE_URL: administrator.href,
				});
				await writeFile(join(app, 'journey.mjs'), journey);
				await run(app, ['journey.mjs', mode, administrator.href], env);
			} finally {
				await control.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
				await control.unsafe(`DROP ROLE IF EXISTS ${name}`);
				await control.unsafe(`DROP ROLE IF EXISTS ${name}_owner`);
				await control.close();
				await rm(root, { recursive: true, force: true });
			}
		},
		120_000,
	);
}

test('a production token app documents no session secret', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-production-mfa-env-'));

	const app = join(root, 'app');

	try {
		generateProject({
			projectName: 'app',
			targetDir: app,
			layers: fixtureLayers(
				parseFixtureArgs(['app', '--frontend=api', '--auth=token', '--mfa', '--yes']),
			),
			templateRoot: resolveTemplateRoot(),
		});
		writeComposition(app);
		expect(Object.keys(await productionEnvironment(app))).not.toContain('SESSION_SECRET');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
