import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ExecutionPersistence } from '@getstrata/core/contracts/persistence';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { generateTotp, generateTotpSecret } from '@getstrata/core/security/totp';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';
import { bootOnFreePort } from '../../helpers/freePort.ts';
import { createIsolatedPostgres, type IsolatedPostgres } from '../../helpers/isolatedPostgres';
import { jsonCsrfHeaders } from '../../helpers/jsonCsrf';
import { createOperationsRole } from '../../helpers/operationsRole';
import { appTest, installGeneratedAppDependencies, repoRoot } from '../../unit/cli/helpers';

const tempDirectories: string[] = [];

const databases: IsolatedPostgres[] = [];

const operationsRoles: Awaited<ReturnType<typeof createOperationsRole>>[] = [];

const runtimeDatabaseSource = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

const ENV_KEYS = [
	'DATABASE_URL',
	'APP_DATABASE_URL',
	'MIGRATION_DATABASE_URL',
	'OPERATIONS_DATABASE_URL',
	'APP_URL',
	'APP_ENV',
	'FRONTEND_MODE',
	'AUTH_DEV_HEADERS',
	'TENANCY_DRIVER',
	'SESSION_SECRET',
	'FEATURE_REGISTRATION',
	'FEATURE_SCIM',
	'SCIM_BEARER_TOKEN',
	'SCIM_TENANT_TOKENS',
	'FEATURE_API_TOKENS',
	'TOKEN_HASH_PEPPER',
	'FEATURE_MFA',
	'FEATURE_FIELD_ENCRYPTION',
	'KMS_ENCRYPTION_KEYRING',
	'MAIL_DRIVER',
	'APP_KEY_PREFIX',
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreRuntime(): void {
	for (const key of ENV_KEYS) {
		const value = originalEnv[key];

		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
}

afterEach(async () => {
	process.chdir(repoRoot);
	restoreRuntime();
	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}

	for (const database of databases.splice(0)) {
		await database.drop();
	}

	for (const operations of operationsRoles.splice(0)) {
		await operations.drop();
	}
});

async function tempDir(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-sec-'));

	tempDirectories.push(directory);

	return directory;
}

function generateFromArgs(directory: string, argv: string[]): string {
	const flags = parseCreateStrataArgs(argv);

	const name = flags.projectName ?? 'app';

	generateProject({
		projectName: name,
		targetDir: join(directory, name),
		layers: layersFromFlags(flags),
		templateRoot: resolveTemplateRoot(),
	});

	return join(directory, name);
}

function cookieHeader(response: Response, previous = ''): string {
	const jar = new Map<string, string>();

	for (const part of previous
		.split(';')
		.map((item) => item.trim())
		.filter(Boolean)) {
		const [name, ...rest] = part.split('=');

		if (name) {
			jar.set(name, rest.join('='));
		}
	}

	for (const header of response.headers.getSetCookie()) {
		const pair = header.split(';')[0] ?? '';

		const [name, ...rest] = pair.split('=');

		if (name) {
			jar.set(name, rest.join('='));
		}
	}

	return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function installWorkspaceApp(app: string): Promise<void> {
	const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
		dependencies: Record<string, string>;
	};

	pkg.dependencies['@getstrata/core'] = `file:${join(repoRoot, 'packages/strata-core')}`;
	pkg.dependencies['@getstrata/bootstrap'] = `file:${join(repoRoot, 'packages/strata-bootstrap')}`;
	pkg.dependencies['@getstrata/cli'] = `file:${join(repoRoot, 'packages/strata-cli')}`;
	await Bun.write(join(app, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
	installGeneratedAppDependencies(app);
}

describe('starter security flows', () => {
	test('generated SCIM SQL is tenant-scoped and registration honors the flag', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'sec-sql',
			'--frontend=react',
			'--api-tokens',
			'--tenancy=rls',
			'--scim',
			'--mfa',
			'--yes',
		]);

		const scim = await readFile(join(app, 'src/http/controllers/ScimController.ts'), 'utf8');

		expect(scim).toContain(
			'ports.database.model(User).where({ ...services.accounts.emailWhere(email), tenant_id: tenantId(ports) }).first()',
		);
		expect(scim).toContain('const scope = { tenant_id: tenantId(ports) };');
		expect(scim).toContain('ports.database.model(User).where(where).count()');
		expect(scim).toContain(
			'ports.database.model(User).where(where).orderBy({ column: "id", direction: "ASC" }).offset(startIndex - 1).limit(count).get()',
		);
		expect(scim).toContain(
			'ports.database.model(User).where({ id, tenant_id: tenantId(ports) }).first()',
		);
		expect(scim).toContain('parsePositiveIntParam');
		expect(scim).toContain('ports.database.model(User).create({');
		expect(scim).toContain('tenant_id: tenantId(ports)');
		expect(scim).not.toContain('FROM users');
		expect(scim).not.toContain('INTO users');
		expect(scim).not.toMatch(/SELECT id, name, email FROM users"/);
		expect(await readAuthSources(app)).toContain('authServices.config.registrationEnabled');
		expect(await readFile(join(app, 'src/bootstrap/auth.ts'), 'utf8')).toContain(
			'createAccountServices(options,',
		);
		expect(await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8')).toContain(
			'auth_one_time_tokens',
		);
		expect(await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8')).toContain(
			'session_valid_after',
		);
		expect(await readFile(join(app, 'src/models/User.ts'), 'utf8')).toContain('tenant_id');
	});

	appTest('cookie+token app rejects CSRF skip on garbage Bearer and requires MFA', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'sec-boot',
			'--frontend=react',
			'--api-tokens',
			'--tenancy=rls',
			'--scim',
			'--mfa',
			'--yes',
		]);

		await installWorkspaceApp(app);
		const database = await createIsolatedPostgres('starter_security');

		databases.push(database);

		if (!runtimeDatabaseSource) {
			throw new Error('RLS fixture requires a restricted runtime PostgreSQL URL.');
		}

		const runtime = new URL(runtimeDatabaseSource);

		runtime.pathname = new URL(database.url).pathname;
		const operations = await createOperationsRole(database.url);

		operationsRoles.push(operations);
		const operationsUrl = new URL(runtime);

		operationsUrl.username = new URL(operations.url).username;
		operationsUrl.password = new URL(operations.url).password;
		process.chdir(app);
		process.env.DATABASE_URL = runtime.href;
		process.env.APP_DATABASE_URL = runtime.href;
		process.env.MIGRATION_DATABASE_URL = database.url;
		process.env.OPERATIONS_DATABASE_URL = operationsUrl.href;
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'react';
		process.env.TENANCY_DRIVER = 'rls';
		process.env.SESSION_SECRET = 'dev-session-secret-change-me-please-32ch';
		process.env.AUTH_DEV_HEADERS = 'false';
		process.env.FEATURE_API_TOKENS = 'true';
		process.env.TOKEN_HASH_PEPPER = 'dev-token-pepper-change-me';
		process.env.FEATURE_SCIM = 'true';
		process.env.SCIM_BEARER_TOKEN = 'tenant-one-scim-token';
		process.env.SCIM_TENANT_TOKENS = '1:tenant-one-scim-token';
		process.env.MAIL_DRIVER = 'log';
		process.env.FEATURE_REGISTRATION = 'true';
		process.env.FEATURE_MFA = 'true';
		process.env.FEATURE_FIELD_ENCRYPTION = 'false';
		process.env.KMS_ENCRYPTION_KEYRING = encryptionKeyring();
		process.env.APP_KEY_PREFIX = 'secboot';

		const { bootstrapApp } = await import(`${join(app, 'src/bootstrap/createApp.ts')}`);

		async function startHttp() {
			const { value } = await bootOnFreePort(async (port) =>
				bootstrapApp({
					migrate: true,
					mode: 'http',
					server: { port, native: { hostname: '127.0.0.1' } },
				}),
			);

			return value;
		}

		const boot = await startHttp();

		let command: Awaited<ReturnType<typeof bootstrapApp>> | undefined;

		const server = boot.server;

		if (!server) {
			throw new Error('Expected application-owned HTTP server');
		}

		const origin = `http://127.0.0.1:${server.port}`;

		try {
			expect(boot.operations).toBeUndefined();
			await (await import(join(app, 'src/db/migrate.ts'))).seed();
			command = await bootstrapApp({ mode: 'command', migrate: false });

			if (!command.operations) {
				throw new Error('Missing fixture operations invocation.');
			}

			const invokeFixture = command.operations;

			const { createUserFactory } = await import(join(app, 'src/db/factories/UserFactory.ts'));

			const { User } = await import(join(app, 'src/models/User.ts'));

			const { verifyPassword } = await import('@getstrata/core/auth/password');

			await invokeFixture(
				{ kind: 'command', actor: { kind: 'system', policy: 'fixture.user-factory' } },
				async ({ database }: ExecutionPersistence) => {
					const factory = await createUserFactory(
						'FactoryPassword!123',
						1,
						async (values: Record<string, unknown>) =>
							(await database.model(User).create(values)).toObject(),
					);

					const made = factory.make({ email: 'factory-made@example.test' });

					expect(made.tenant_id).toBe(1);
					expect(made.password).not.toBe('FactoryPassword!123');
					expect(await verifyPassword('FactoryPassword!123', made.password)).toBe(true);
					expect(
						await database.model(User).query().where({ email: made.email }).first(),
					).toBeNull();
					const created = await factory.create({ email: 'factory-created@example.test' });

					expect(created.tenant_id).toBe(1);
					expect(await verifyPassword('FactoryPassword!123', created.password)).toBe(true);
					expect(
						await database.model(User).query().where({ email: created.email }).value('id'),
					).toBe(created.id);
				},
			);
			const loginPage = await fetch(`${origin}/login`);

			const loginHtml = await loginPage.text();

			const csrf = /name="_token" value="([^"]+)"/.exec(loginHtml)?.[1] ?? '';

			const cookies = cookieHeader(loginPage);

			expect(loginPage.headers.getSetCookie().some((item) => item.includes('HttpOnly'))).toBe(true);

			const forged = await fetch(`${origin}/forgot-password`, {
				method: 'POST',
				headers: {
					cookie: cookies,
					authorization: 'Bearer garbage-token',
					origin,
					'content-type': 'application/x-www-form-urlencoded',
				},
				body: new URLSearchParams({ email: 'demo@example.com' }),
			});

			expect(forged.status).toBe(401);
			expect(forged.headers.get('location')).toBeNull();

			const forgedWithCsrf = await fetch(`${origin}/forgot-password`, {
				method: 'POST',
				redirect: 'manual',
				headers: {
					cookie: cookies,
					authorization: 'Bearer garbage-token',
					origin,
					'content-type': 'application/x-www-form-urlencoded',
				},
				body: new URLSearchParams({ _token: csrf, email: 'demo@example.com' }),
			});

			expect(forgedWithCsrf.status).toBe(401);
			expect(forgedWithCsrf.headers.get('location')).toBeNull();
			const missingCsrf = await fetch(`${origin}/forgot-password`, {
				method: 'POST',
				redirect: 'manual',
				headers: { cookie: cookies, origin, 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ email: 'demo@example.com' }),
			});

			expect(missingCsrf.status).toBe(403);

			const allowed = await fetch(`${origin}/forgot-password`, {
				method: 'POST',
				headers: {
					cookie: cookies,
					origin,
					'content-type': 'application/x-www-form-urlencoded',
				},
				body: new URLSearchParams({ _token: csrf, email: 'demo@example.com' }),
				redirect: 'manual',
			});

			expect(allowed.status).toBe(302);

			process.env.FEATURE_REGISTRATION = 'false';
			// The admitted app retains its captured config; the alternate app captures the new flag.
			expect((await fetch(`${origin}/register`)).status).toBe(200);
			const disabled = await startHttp();

			const disabledServer = disabled.server;

			if (!disabledServer) {
				throw new Error('Expected disabled-registration HTTP server');
			}

			const disabledOrigin = `http://127.0.0.1:${disabledServer.port}`;

			try {
				const register = await fetch(`${disabledOrigin}/register`);

				expect(register.status).toBe(404);
				const apiRegister = await fetch(`${disabledOrigin}/api/v1/auth/register`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ name: 'A', email: 'a@example.com', password: 'long-password' }),
				});

				expect(apiRegister.status).toBe(403);
				const registerCsrf = await jsonCsrfHeaders(disabledOrigin);

				const apiRegisterWithCsrf = await fetch(`${disabledOrigin}/api/v1/auth/register`, {
					method: 'POST',
					headers: registerCsrf.headers,
					body: JSON.stringify({ name: 'A', email: 'a@example.com', password: 'long-password' }),
				});

				expect(apiRegisterWithCsrf.status).toBe(404);
			} finally {
				expect(
					(await disabled.application.stop({ reason: 'registration scenario complete' }))
						.successful,
				).toBe(true);
				process.env.APP_URL = origin;
				process.env.FEATURE_REGISTRATION = 'true';
			}

			expect((await fetch(`${origin}/scim/v2/Users`)).status).toBe(401);
			expect(
				(
					await fetch(`${origin}/scim/v2/Users`, {
						headers: { authorization: 'Bearer ' },
					})
				).status,
			).toBe(401);

			const secret = generateTotpSecret();

			await invokeFixture(
				{ kind: 'command', actor: { kind: 'system', policy: 'fixture.enable-mfa' } },
				({ database }: ExecutionPersistence) =>
					database.execute({
						text: 'UPDATE users SET mfa_enabled = TRUE, mfa_secret = $1 WHERE email = $2',
						params: [
							createMfaSecretCodec(process.env).protectMfaSecret(secret),
							'demo@example.com',
						],
					}),
			);
			const loginCsrf = await jsonCsrfHeaders(origin);

			const withoutMfa = await fetch(`${origin}/api/v1/auth/tokens`, {
				method: 'POST',
				headers: loginCsrf.headers,
				body: JSON.stringify({ email: 'demo@example.com', password: 'StrataDemo!ChangeMe' }),
			});

			expect(withoutMfa.status).toBe(401);
			expect(await withoutMfa.json()).toMatchObject({ error: 'mfa_required' });

			const withMfa = await fetch(`${origin}/api/v1/auth/tokens`, {
				method: 'POST',
				headers: loginCsrf.headers,
				body: JSON.stringify({
					email: 'demo@example.com',
					password: 'StrataDemo!ChangeMe',
					mfa_code: generateTotp(secret),
				}),
			});

			expect(withMfa.status).toBe(200);
			expect(((await withMfa.json()) as { token: string }).token.startsWith('strp_')).toBe(true);

			const guestHome = await fetch(`${origin}/`);

			expect(guestHome.status).toBe(200);
			const guestHtml = await guestHome.text();

			expect(guestHtml).not.toContain('StrataDemo!ChangeMe');
			expect(guestHtml).not.toContain('demo@example.com');
			expect(guestHtml).not.toContain('admin@example.test');

			const htmlLoginPage = await fetch(`${origin}/login`);

			const htmlLoginHtml = await htmlLoginPage.text();

			const htmlCsrf = /name="_token" value="([^"]+)"/.exec(htmlLoginHtml)?.[1] ?? '';

			const htmlCookies = cookieHeader(htmlLoginPage);

			const htmlWithoutMfa = await fetch(`${origin}/login`, {
				method: 'POST',
				headers: {
					cookie: htmlCookies,
					origin,
					'content-type': 'application/x-www-form-urlencoded',
				},
				body: new URLSearchParams({
					_token: htmlCsrf,
					email: 'demo@example.com',
					password: 'StrataDemo!ChangeMe',
				}),
				redirect: 'manual',
			});

			expect(htmlWithoutMfa.status).toBe(302);
			expect(htmlWithoutMfa.headers.get('location') ?? '').toContain('/login/mfa');
			// The pending proof carries the app key prefix like the session cookie.
			expect(
				htmlWithoutMfa.headers.getSetCookie().filter((item) => item.includes('_mfa_pending=')),
			).toEqual([expect.stringMatching(/^secboot_mfa_pending=v1\./)]);
		} finally {
			await command?.context.dispose();
			expect(
				(await boot.application.stop({ reason: 'security fixture complete' })).successful,
			).toBe(true);
		}
	});
});

async function readAuthSources(app: string): Promise<string> {
	const paths = [
		'src/http/auth/account.ts',
		'src/http/controllers/AuthController.ts',
		'src/routes/api.ts',
		'src/routes/web.ts',
	];

	const web = join(app, 'src/http/controllers/AuthWebController.ts');

	if (existsSync(web)) {
		paths.push('src/http/controllers/AuthWebController.ts');
	}

	return (await Promise.all(paths.map((path) => readFile(join(app, path), 'utf8')))).join('\n');
}
