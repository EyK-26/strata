import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AppDefinition, ApplicationAuthServices } from '@getstrata/bootstrap/application';
import { createLocalInspector } from '@getstrata/bootstrap/metricsRoutes';
import { EnvValidationError } from '@getstrata/core/config/envSchema';
import { createServiceToken } from '@getstrata/core/contracts/token';

import { applicationCommands } from '../../../packages/strata-cli/src/applicationCommands';
import { secretsCheckCommand } from '../../../packages/strata-cli/src/commands/secretsCheck';
import { defineApp } from '../../../src/bootstrap/application.ts';
import { createGuestServices, defineAuth } from '../../../src/bootstrap/auth/accounts';
import { resolveDatabaseOptions } from '../../../src/bootstrap/databaseCommands.ts';

const runtimeUrl =
	'postgresql://runtime:check-environment-secret-of-sufficient-length@127.0.0.1:1/check';

function definition(
	overrides: Partial<AppDefinition<ApplicationAuthServices>> = {},
): AppDefinition<ApplicationAuthServices> {
	return {
		root: tmpdir(),
		frontend: 'api',
		tenancy: 'none',
		models: [],

		database: (env) => ({ url: env.APP_DATABASE_URL ?? runtimeUrl }),
		ensureDatabase: async () => {
			throw new Error('checkEnvironment must not provision.');
		},
		migrate: async () => {
			throw new Error('checkEnvironment must not migrate.');
		},
		outbox: { listeners: [] },
		auth: {
			token: createServiceToken<ApplicationAuthServices>('check.environment'),
			create: () => {
				throw new Error('checkEnvironment must not create auth services.');
			},
		},
		...overrides,
	};
}

/** A production environment that passes every rule, without the settings under test. */
const PRODUCTION = Object.freeze({
	APP_ENV: 'production',
	APP_URL: 'https://check.example.test',
	APP_DATABASE_URL: runtimeUrl,
	STORAGE_DRIVER: 's3',
	AWS_ACCESS_KEY_ID: 'access',
	AWS_SECRET_ACCESS_KEY: 'secret',
	AWS_BUCKET: 'bucket',
	AUTH_DEV_HEADERS: 'false',
	TENANT_DEV_HEADERS: 'false',
	TOKEN_HASH_PEPPER: 'p'.repeat(48),
	SESSION_SECRET: 's'.repeat(48),
	SIGNED_URL_SECRET: 'g'.repeat(48),
	MAIL_HOST: 'smtp.example.test',
	MAIL_FROM: 'noreply@example.test',
	REDIS_URL: 'redis://127.0.0.1:1',
});

const warnings: string[] = [];

const warn = spyOn(console, 'warn').mockImplementation((message: unknown) => {
	warnings.push(String(message));
});

afterEach(() => {
	warnings.length = 0;
	warn.mockClear();
});

test('declared secrets reject placeholders at preflight and boot without disclosing values', async () => {
	const settings = {
		PAYMENTS: { secret: true },
		PARTNER_DSN: { secret: true, default: 'https://partner:%63hange-me@service.test/' },
		BANNER: {},
	};

	const app = defineApp(
		definition({ defaults: { MAIL_DRIVER: 'smtp' }, environmentSchema: settings }),
	);

	settings.PAYMENTS.secret = false;
	const unsafe = {
		...PRODUCTION,
		APP_ENV: 'staging',
		PAYMENTS: 'private-CHANGE-ME-value',
		BANNER: 'change-me',
	};

	const expected =
		'Production startup blocked: replace the generated placeholder values for PAYMENTS, PARTNER_DSN.';

	expect(() => app.checkEnvironment(unsafe)).toThrow(new Error(expected));
	await expect(app.createApp({ environment: unsafe })).rejects.toThrow(new Error(expected));
	expect(() =>
		app.checkEnvironment({
			...unsafe,
			APP_ENV: 'production',
			PAYMENTS: 'configured',
			PARTNER_DSN: 'https://service.test',
		}),
	).not.toThrow();
	expect(() => app.checkEnvironment({ ...unsafe, APP_ENV: 'local' })).not.toThrow();
});

test('checkEnvironment applies the application defaults the way a boot does', () => {
	const { checkEnvironment } = defineApp(
		definition({
			defaults: { CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis', MAIL_DRIVER: 'smtp' },
		}),
	);

	checkEnvironment(PRODUCTION);

	// The defaults choose Redis and SMTP: no single-process warning and no log-mailer refusal.
	expect(warnings.filter((line) => /CACHE_DRIVER|QUEUE_DRIVER/.test(line))).toEqual([]);

	// The caller's environment still overrides a default.
	checkEnvironment({ ...PRODUCTION, CACHE_DRIVER: 'array' });
	expect(warnings.some((line) => line.includes('CACHE_DRIVER is array'))).toBe(true);
});

test('checkEnvironment throws what the boot throws, including a setting only a default enables', () => {
	const { checkEnvironment } = defineApp(
		definition({ defaults: { MAIL_DRIVER: 'smtp', ADMIN_API_TOKEN: 'operator-rotated-token' } }),
	);

	// Tokens are on by the application's default, so production needs their expiry.
	expect(() => checkEnvironment(PRODUCTION)).toThrow('API_TOKEN_DEFAULT_EXPIRY_DAYS');
	expect(() =>
		checkEnvironment({ ...PRODUCTION, API_TOKEN_DEFAULT_EXPIRY_DAYS: '30' }),
	).not.toThrow();
	expect(() => checkEnvironment({ ...PRODUCTION, CACHE_DRIVER: 'memcached' })).toThrow(
		'CACHE_DRIVER',
	);
});

test('a production tenancy app without public tenancy is warned that other hosts answer 403', () => {
	const defaults = { MAIL_DRIVER: 'smtp', CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis' };

	const operations = runtimeUrl.replace('runtime:', 'operations:');

	const rlsEnvironment = { ...PRODUCTION, OPERATIONS_DATABASE_URL: operations };

	defineApp(definition({ tenancy: 'rls', defaults })).checkEnvironment(rlsEnvironment);
	expect(warnings.filter((line) => line.includes('no publicTenancy'))).toEqual([
		'[production] Tenancy is on and defineApp has no publicTenancy: guests get tenant 1 on the APP_URL host (check.example.test) only, and guest requests for any other host answer 403. Pass publicTenancy or createPublicTenancy to defineApp to map hostnames to tenants.',
	]);

	warnings.length = 0;

	const resolveTenantId = async () => 1;

	defineApp(
		definition({ tenancy: 'rls', defaults, publicTenancy: { resolveTenantId } }),
	).checkEnvironment(rlsEnvironment);
	defineApp(
		definition({ tenancy: 'rls', defaults, createPublicTenancy: () => undefined }),
	).checkEnvironment(rlsEnvironment);
	defineApp(definition({ defaults })).checkEnvironment(PRODUCTION);
	defineApp(definition({ tenancy: 'rls', defaults })).checkEnvironment({
		...rlsEnvironment,
		APP_ENV: 'development',
	});
	expect(warnings.filter((line) => line.includes('publicTenancy'))).toEqual([]);
});

test('RLS preflight checks the operations database before opening connections', () => {
	const defaults = { MAIL_DRIVER: 'smtp', CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis' };

	const { checkEnvironment } = defineApp(definition({ tenancy: 'rls', defaults }));

	expect(() => checkEnvironment(PRODUCTION)).toThrow('set OPERATIONS_DATABASE_URL for RLS tenancy');
	expect(() => checkEnvironment({ ...PRODUCTION, OPERATIONS_DATABASE_URL: runtimeUrl })).toThrow(
		'distinct PostgreSQL login role',
	);
	expect(() =>
		checkEnvironment({ ...PRODUCTION, OPERATIONS_DATABASE_URL: `${runtimeUrl}_other` }),
	).toThrow('same PostgreSQL host');
});

test('production and staging preflight and boot reject the same deterministic configuration', async () => {
	const defaults = { MAIL_DRIVER: 'smtp', CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis' };

	const operations = runtimeUrl.replace('runtime:', 'operations:');

	for (const APP_ENV of ['production', 'staging']) {
		for (const [tenancy, supplied, message] of [
			['rls', { OPERATIONS_DATABASE_URL: ' ' }, 'set OPERATIONS_DATABASE_URL for RLS tenancy'],
			['rls', { OPERATIONS_DATABASE_URL: `${operations}_other` }, 'same PostgreSQL host'],
			['rls', { OPERATIONS_DATABASE_URL: runtimeUrl }, 'distinct PostgreSQL login role'],
			['none', { OPERATIONS_DATABASE_URL: operations }, 'only supported by RLS'],
			['none', { DB_POOL_MAX: '0' }, 'DB_POOL_MAX'],
			['none', { QUEUE_DRIVER: 'invalid' }, 'QUEUE_DRIVER'],
			['none', { TENANCY_DRIVER: 'rls' }, 'schema tenancy'],
		] as const) {
			const environment = { ...PRODUCTION, APP_ENV, ...supplied };

			const app = defineApp(definition({ defaults, tenancy, database: resolveDatabaseOptions }));

			expect(() => app.checkEnvironment(environment)).toThrow(message);
			await expect(app.bootstrapApp({ environment })).rejects.toThrow(message);
		}
	}
});

test('preflight and boot report independent configuration failures together before resolving the database', async () => {
	const base = definition();

	let databaseResolutions = 0;

	const app = defineApp({
		...base,
		tenancy: 'rls',
		defaults: { MAIL_DRIVER: 'smtp', CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis' },
		auth: { ...base.auth, session: false, signedUrls: true },
		database: (env) => {
			databaseResolutions++;

			return base.database(env);
		},
	});

	const environment = {
		...PRODUCTION,
		REDIS_URL: undefined,
		MAIL_HOST: undefined,
		MAIL_FROM: undefined,
		SESSION_SECRET: undefined,
		SIGNED_URL_SECRET: undefined,
	};

	let preflightFailure: unknown;

	try {
		app.checkEnvironment(environment);
	} catch (error) {
		preflightFailure = error;
	}

	if (!(preflightFailure instanceof Error)) {
		throw new Error('Expected preflight to reject the supplied environment.');
	}

	const { message } = preflightFailure;

	for (const setting of [
		'OPERATIONS_DATABASE_URL for RLS tenancy',
		'REDIS_URL for Redis cache or queues',
		'MAIL_HOST for SMTP',
		'MAIL_FROM for SMTP',
		'SIGNED_URL_SECRET for signed routes',
	]) {
		expect(message).toContain(setting);
	}

	await expect(app.bootstrapApp({ environment })).rejects.toMatchObject({ message });

	const invalid = { ...environment, PORT: 'eighty', FRONTEND_MODE: 'htmx' };

	expect(() => app.checkEnvironment(invalid)).toThrow(EnvValidationError);
	await expect(app.bootstrapApp({ environment: invalid })).rejects.toMatchObject({
		name: 'EnvValidationError',
		issues: [
			expect.objectContaining({ name: 'PORT' }),
			expect.objectContaining({ name: 'FRONTEND_MODE' }),
		],
	});
	expect(databaseResolutions).toBe(0);
});

test('preflight resolves the database and boot shares its frozen environment with driver factories', async () => {
	const read: Readonly<Record<string, string | undefined>>[] = [];

	const stopBeforeAcquisition = new Error(
		'Public tenancy is composed with live invocation at boot.',
	);

	let publicTenancyCalls = 0;

	const app = defineApp(
		definition({
			defaults: {
				DATABASE_URL: 'postgres://development@localhost/development',
				MAIL_DRIVER: 'smtp',
				CACHE_DRIVER: 'redis',
			},
			tenancy: 'rls',
			createPublicTenancy: () => {
				publicTenancyCalls++;
				throw stopBeforeAcquisition;
			},
			database: (env) => {
				read.push(env);

				return { url: env.CUSTOM_DATABASE_URL ?? '' };
			},
			mail: (env) => {
				read.push(env);

				return { send: async () => {} };
			},
		}),
	);

	const environment = {
		...PRODUCTION,
		CUSTOM_DATABASE_URL: runtimeUrl.replace('/check', '/custom_check'),
		OPERATIONS_DATABASE_URL: runtimeUrl
			.replace('runtime:', 'operations:')
			.replace('/check', '/custom_check'),
		CACHE_DRIVER: ' ',
	};

	app.checkEnvironment(environment);
	expect(read).toHaveLength(1);
	expect(publicTenancyCalls).toBe(0);
	expect(Object.isFrozen(read[0])).toBe(true);
	expect(read[0]).toMatchObject({
		CACHE_DRIVER: 'redis',
		CUSTOM_DATABASE_URL: environment.CUSTOM_DATABASE_URL,
		TENANCY_DRIVER: 'rls',
	});
	expect(read[0]?.DATABASE_URL).toBeUndefined();
	await expect(app.bootstrapApp({ environment })).rejects.toBe(stopBeforeAcquisition);
	expect(read).toHaveLength(3);
	expect(read[1]).toEqual(read[0]);
	expect(read[1]).toBe(read[2]);
	expect(Object.isFrozen(read[1])).toBe(true);
	expect(publicTenancyCalls).toBe(1);
	await expect(
		app.bootstrapApp({
			environment: { ...environment, CUSTOM_DATABASE_URL: 'mysql://hidden:secret@localhost/app' },
		}),
	).rejects.toThrow('Expected a postgres://');
});

test('a test boot rejects a development default or a custom resolver that ignores the test role', async () => {
	const selected = 'postgresql://test@localhost:5432/selected';

	const environment = {
		APP_ENV: 'test',
		NODE_ENV: 'test',
		APP_DATABASE_URL: selected,
		TEST_DATABASE_URL: selected,
	};

	const ignoredRole = defineApp(
		definition({
			database: () => ({ url: 'postgres://development@localhost/selected' }),
		}),
	);

	await expect(ignoredRole.bootstrapApp({ environment })).rejects.toThrow(
		'database resolver must use TEST_DATABASE_URL',
	);

	const collision = defineApp(
		definition({
			defaults: { DATABASE_URL: 'postgres://development@127.0.0.1/s%65lected' },
		}),
	);

	await expect(collision.bootstrapApp({ environment })).rejects.toThrow(
		'separate from the application default DATABASE_URL',
	);
});

test('preflight validates pool options returned by custom database resolvers', async () => {
	for (const [options, message] of [
		[{ max: 0 }, 'pool max'],
		[{ poolTimeout: 0 }, 'poolTimeout'],
		[{ url: 'postgres://runtime:private@localhost:invalid/check' }, 'incomplete postgres: URL'],
	] as const) {
		const app = defineApp(
			definition({
				defaults: { MAIL_DRIVER: 'smtp' },
				database: () => ({ url: runtimeUrl, ...options }),
			}),
		);

		expect(() => app.checkEnvironment(PRODUCTION)).toThrow(message);
		await expect(app.bootstrapApp({ environment: PRODUCTION })).rejects.toThrow(message);
	}
});

test('resolved runtime credentials fail before factories, provisioning, migrations or acquisition', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-resolved-preflight-'));

	const application = join(root, 'application.mjs');

	const key = `resolvedPreflight${crypto.randomUUID().replaceAll('-', '')}`;

	await writeFile(
		application,
		`export const checkEnvironment = environment => globalThis.${key}.app.checkEnvironment(environment);
export const bootstrapApp = options => globalThis.${key}.app.bootstrapApp({ ...options, environment: globalThis.${key}.environment });
`,
	);

	try {
		for (const APP_ENV of ['production', 'staging']) {
			for (const [url, message] of [
				[runtimeUrl.replace('runtime:', 'postgres:'), 'NOBYPASSRLS role, not postgres'],
				[runtimeUrl.replace('runtime:', '%72oot:'), 'NOBYPASSRLS role, not root'],
				[
					runtimeUrl.replace('runtime:check-environment-secret-of-sufficient-length', ''),
					'role username',
				],
				[
					runtimeUrl.replace('check-environment-secret-of-sufficient-length', 'change-me'),
					'placeholder',
				],
				[
					runtimeUrl.replace('check-environment-secret-of-sufficient-length', '%63hange-me'),
					'placeholder',
				],
			] as const) {
				let resolutions = 0;

				const effects: string[] = [];

				const app = defineApp(
					definition({
						root,
						tenancy: 'rls',
						defaults: { MAIL_DRIVER: 'smtp', CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis' },
						database: () => {
							resolutions++;

							return { url };
						},
						mail: () => {
							effects.push('mail');

							return { send: async () => {} };
						},
						ensureDatabase: async () => {
							effects.push('provision');

							return url;
						},
						migrate: async () => {
							effects.push('migrate');
						},
					}),
				);

				const environment = {
					...PRODUCTION,
					APP_ENV,
					OPERATIONS_DATABASE_URL: runtimeUrl.replace('runtime:', 'operations:'),
				};

				Object.assign(globalThis, { [key]: { app, environment } });

				expect(() => app.checkEnvironment(environment)).toThrow(message);
				await expect(app.bootstrapApp({ environment, migrate: true })).rejects.toThrow(message);
				await expect(secretsCheckCommand(environment, application)).rejects.toThrow(message);

				const failed = await applicationCommands({ root, application })['outbox:failed']?.();

				if (!failed) {
					throw new Error('Missing outbox:failed command.');
				}

				await expect(Promise.resolve(failed())).rejects.toThrow(message);
				expect(resolutions).toBe(4);
				expect(effects).toEqual([]);
			}
		}
	} finally {
		Reflect.deleteProperty(globalThis, key);
		await rm(root, { force: true, recursive: true });
	}
});

test('a test database selection drops deployment-only DSNs and requires a distinct Redis endpoint', () => {
	const selected = 'postgresql://test@localhost:5432/isolated_tests';

	const defaults = {
		DATABASE_URL: 'postgresql://runtime@localhost:5432/application',
		MIGRATION_DATABASE_URL: 'postgresql://admin@localhost:5432/application',
		OPERATIONS_DATABASE_URL: 'postgresql://ops@localhost:5432/application',
		REDIS_URL: 'redis://127.0.0.1:6379/0',
	};

	const seen: Array<Readonly<Record<string, string | undefined>>> = [];

	const app = defineApp(
		definition({
			defaults,
			database(environment) {
				seen.push(environment);

				return { url: environment.APP_DATABASE_URL ?? runtimeUrl };
			},
		}),
	);

	const environment = { APP_ENV: 'test', APP_DATABASE_URL: selected, TEST_DATABASE_URL: selected };

	app.checkEnvironment(environment);
	expect(seen[0]?.APP_DATABASE_URL).toBe(selected);
	expect(seen[0]?.MIGRATION_DATABASE_URL).toBeUndefined();
	expect(seen[0]?.OPERATIONS_DATABASE_URL).toBeUndefined();
	expect(seen[0]?.REDIS_URL).toBeUndefined();

	expect(() =>
		app.checkEnvironment({ ...environment, REDIS_URL: 'redis://fixture@localhost:6379/1' }),
	).toThrow('TEST_REDIS_URL must use a separate Redis server from REDIS_URL.');
	app.checkEnvironment({ ...environment, REDIS_URL: 'redis://localhost:6380' });
	expect(seen.at(-1)?.REDIS_URL).toBe('redis://localhost:6380');
});

test('defineApp rejects non-callable HTTP extension values before resolving services', () => {
	const base = definition({
		database: () => {
			throw new Error('must not resolve');
		},
	});

	for (const hook of ['beforeAuthentication', 'renderError'] as const) {
		expect(() =>
			Reflect.apply(defineApp, undefined, [{ ...base, http: { [hook]: true } }]),
		).toThrow(`The HTTP ${hook} extension must be a function.`);
	}
});

test('active-only tenant configuration requires a boolean and the built-in resolver', () => {
	const base = definition({ tenancy: 'rls' });

	const resolveTenant = async () => null;

	expect(() =>
		Reflect.apply(defineApp, undefined, [{ ...base, activeTenantsOnly: 'true' }]),
	).toThrow('activeTenantsOnly must be a boolean');
	expect(() => defineApp({ ...base, activeTenantsOnly: true, resolveTenant })).toThrow(
		'requires the built-in tenant resolver',
	);
	expect(() => defineApp({ ...base, activeTenantsOnly: false, resolveTenant })).not.toThrow();
});

test('a stateless application refuses an auth factory that enables a session guard', async () => {
	const base = definition({ tenancy: 'none' });

	const app = defineApp({
		...base,
		auth: {
			...base.auth,
			session: false,
			create: (options) =>
				createGuestServices(options, {
					...defineAuth({ guards: [] }),
					tenantTable: false,
					serverViews: false,
					cookie: true,
				}),
		},
	});

	await expect(
		app.createApp({
			environment: {
				APP_ENV: 'test',
				APP_DATABASE_URL: runtimeUrl,
				SESSION_SECRET: 'session-secret-for-auth-fixture-long-enough',
			},
		}),
	).rejects.toThrow('Expected auth services without a session guard.');
});

test('application preflight rejects a local inspector on a production boot before any resources open', () => {
	const http = { inspector: createLocalInspector() };

	const app = defineApp(definition({ http }));

	Reflect.deleteProperty(http, 'inspector');
	expect(() => app.checkEnvironment(PRODUCTION)).toThrow('Local inspection');
});

test('a selected capability with missing settings stops HTTP boots and the check in every environment', async () => {
	const capable = definition();

	const app = defineApp({
		...capable,
		auth: {
			...capable.auth,
			capabilities: { github: true, oidc: true, saml: true, scim: true },
		},
	});

	const bare = { ...PRODUCTION, APP_ENV: 'local' };

	const expected = [
		'Capabilities selected in the auth configuration are missing settings:',
		'  - github: set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET',
		'  - oidc: set OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET',
		'  - saml: set SAML_IDP_SSO_URL, SAML_IDP_CERT, SAML_SP_ENTITY_ID, SAML_ACS_URL, SAML_IDP_ISSUER',
		'  - scim: set SCIM_TENANT_TOKENS or SCIM_BEARER_TOKEN',
	].join('\n');

	expect(() => app.checkEnvironment(bare)).toThrow(new Error(expected));
	await expect(app.createApp({ environment: bare, mode: 'http' })).rejects.toThrow(
		new Error(expected),
	);
	await expect(app.createAppServer({ environment: bare })).rejects.toThrow(new Error(expected));

	const configured = Object.fromEntries(
		[
			'GITHUB_CLIENT_ID',
			'GITHUB_CLIENT_SECRET',
			'OIDC_ISSUER',
			'OIDC_CLIENT_ID',
			'OIDC_CLIENT_SECRET',
			'SAML_IDP_SSO_URL',
			'SAML_IDP_CERT',
			'SAML_SP_ENTITY_ID',
			'SAML_ACS_URL',
			'SAML_IDP_ISSUER',
			'SCIM_TENANT_TOKENS',
		].map((name) => [name, 'configured']),
	);

	expect(() => app.checkEnvironment({ ...bare, ...configured })).not.toThrow();
	// A workspace map carries the single sign-on settings instead.
	expect(() =>
		app.checkEnvironment({
			...bare,
			GITHUB_CLIENT_ID: 'id',
			GITHUB_CLIENT_SECRET: 'secret',
			SCIM_BEARER_TOKEN: 'token',
			ENTERPRISE_SSO_WORKSPACES: '{}',
		}),
	).not.toThrow();
});

test('only a boot that serves HTTP needs provider settings in production; what is present is checked', async () => {
	const stopBeforeAcquisition = new Error('Past the production checks.');

	const capable = definition({
		createPublicTenancy: () => {
			throw stopBeforeAcquisition;
		},
		defaults: { MAIL_DRIVER: 'smtp' },
	});

	const app = defineApp({
		...capable,
		auth: {
			...capable.auth,
			capabilities: { github: true, oidc: true, saml: true, scim: true },
		},
	});

	const bare = { ...PRODUCTION, SCIM_BEARER_TOKEN: '' };

	await expect(app.createApp({ environment: bare })).rejects.toBe(stopBeforeAcquisition);

	for (const missing of [
		'set OAUTH_STATE_SECRET',
		'set SCIM_BEARER_TOKEN or SCIM_TENANT_TOKENS while SCIM is on',
		'set SAML_IDP_CERT, SAML_IDP_SSO_URL',
	]) {
		expect(() => app.checkEnvironment(bare)).toThrow(missing);
		await expect(app.createApp({ environment: bare, mode: 'http' })).rejects.toThrow(missing);
	}

	expect(() => app.checkEnvironment(bare)).not.toThrow('rotate SCIM_BEARER_TOKEN');

	for (const [present, message] of [
		[{ SCIM_BEARER_TOKEN: 'short' }, 'SCIM_BEARER_TOKEN must be at least'],
		[{ SCIM_BEARER_TOKEN: 'dev-scim-token-change-me' }, 'SCIM_BEARER_TOKEN'],
		[
			{ SAML_WANT_RESPONSE_SIGNED: 'false', SAML_WANT_ASSERTION_SIGNED: 'false' },
			'SAML response signature',
		],
	] as const) {
		await expect(app.createApp({ environment: { ...bare, ...present } })).rejects.toThrow(message);
	}
});

test('a supplied database URL excludes every development database default', () => {
	const seen: Readonly<Record<string, string | undefined>>[] = [];

	const { checkEnvironment } = defineApp(
		definition({
			defaults: {
				DATABASE_URL: 'postgres://dev@127.0.0.1:1/dev',
				MIGRATION_DATABASE_URL: 'postgres://admin@127.0.0.1:1/dev',
			},
			database: (env) => {
				seen.push(env);

				return { url: env.APP_DATABASE_URL ?? env.DATABASE_URL ?? '' };
			},
		}),
	);

	checkEnvironment({ APP_ENV: 'local' });
	checkEnvironment({ APP_ENV: 'local', DATABASE_URL: runtimeUrl });
	// A blank value is not a supplied one.
	checkEnvironment({ APP_ENV: 'local', DATABASE_URL: ' ' });

	const defaults = {
		DATABASE_URL: 'postgres://dev@127.0.0.1:1/dev',
		MIGRATION_DATABASE_URL: 'postgres://admin@127.0.0.1:1/dev',
	};

	expect(seen[0]).toMatchObject(defaults);
	expect(seen[1]?.DATABASE_URL).toBe(runtimeUrl);
	expect(seen[1]?.MIGRATION_DATABASE_URL).toBeUndefined();
	expect(seen[2]).toMatchObject(defaults);
});

test('a definition that cannot be booted is refused where it is declared', () => {
	const refused = (overrides: Record<string, unknown>) => () =>
		defineApp(definition(overrides as Partial<AppDefinition<ApplicationAuthServices>>));

	expect(refused({ tenancy: 'schema' })).toThrow('Application tenancy must be none or rls.');
	expect(refused({ queueIdentity: {} })).toThrow('Queue identity requires a signed handoff.');
	expect(
		refused({ queueIdentity: { handoff: { seal() {}, verify() {} }, systemJobs: 'all' } }),
	).toThrow('Queue system job allowlist must be an array.');
});
