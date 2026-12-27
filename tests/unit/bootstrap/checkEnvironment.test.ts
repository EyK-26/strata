import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applicationCommands } from '#cli/applicationCommands';
import { secretsCheckCommand } from '#cli/commands/secretsCheck';
import * as loader from '#cli/loadApplication';
import { EnvValidationError } from '#core/config/envSchema';
import { createServiceToken } from '#core/contracts/token';
import { defineModel, encrypted, field } from '#core/database/modelAuthoring';

import type { ComposedApplication } from '../../../src/bootstrap/application';
import type {
	AppDefinition,
	ApplicationAuthServices,
} from '../../../src/bootstrap/application/compose';
import { composeDefinition } from '../../../src/bootstrap/application/compose';
import { loadApplicationConfig } from '../../../src/bootstrap/application/config';
import { createGuestServices, defineAuth } from '../../../src/bootstrap/auth/accounts';
import { redacted } from '../../../src/bootstrap/bootRefusal';
import { resolveDatabaseOptions } from '../../../src/bootstrap/databaseCommands.ts';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

const runtimeUrl =
	'postgresql://runtime:check-environment-secret-of-sufficient-length@127.0.0.1:1/check';

function definition(
	overrides: Partial<AppDefinition<ApplicationAuthServices>> = {},
): AppDefinition<ApplicationAuthServices> {
	return {
		root: tmpdir(),
		frontend: 'api',
		tenancy: 'none',

		database: (env) => ({ url: env.APP_DATABASE_URL ?? runtimeUrl }),
		ensureDatabase: async () => {
			throw new Error('checkEnvironment must not provision.');
		},
		migrate: async () => {
			throw new Error('checkEnvironment must not migrate.');
		},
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
	CACHE_DRIVER: 'array',
	QUEUE_DRIVER: 'sync',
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
	MAIL_DRIVER: 'smtp',
});

/** What a deployment chooses for its drivers. */
const DEPLOYED = Object.freeze({
	...PRODUCTION,
	CACHE_DRIVER: 'redis',
	QUEUE_DRIVER: 'redis',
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

	const app = composeDefinition(definition({ environmentSchema: settings }));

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
	await expect(app.boot({ environment: unsafe })).rejects.toThrow(new Error(expected));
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

test('RLS preflight checks the operations database before opening connections', () => {
	const { checkEnvironment } = composeDefinition(definition({ tenancy: 'rls' }));

	expect(() => checkEnvironment(DEPLOYED)).toThrow(
		'Missing required settings: OPERATIONS_DATABASE_URL',
	);
	expect(() => checkEnvironment({ ...DEPLOYED, OPERATIONS_DATABASE_URL: runtimeUrl })).toThrow(
		'distinct PostgreSQL login role',
	);
	expect(() =>
		checkEnvironment({ ...DEPLOYED, OPERATIONS_DATABASE_URL: `${runtimeUrl}_other` }),
	).toThrow('same PostgreSQL host');
});

test('production and staging preflight and boot reject the same deterministic configuration', async () => {
	const operations = runtimeUrl.replace('runtime:', 'operations:');

	for (const APP_ENV of ['production', 'staging']) {
		for (const [tenancy, supplied, message] of [
			[
				'rls',
				{ OPERATIONS_DATABASE_URL: ' ' },
				'Missing required settings: OPERATIONS_DATABASE_URL',
			],
			['rls', { OPERATIONS_DATABASE_URL: `${operations}_other` }, 'same PostgreSQL host'],
			['rls', { OPERATIONS_DATABASE_URL: runtimeUrl }, 'distinct PostgreSQL login role'],
			['none', { OPERATIONS_DATABASE_URL: operations }, 'only supported by RLS'],
			['none', { DB_POOL_MAX: '0' }, 'DB_POOL_MAX'],
			['none', { QUEUE_DRIVER: 'invalid' }, 'QUEUE_DRIVER'],
			['none', { TENANCY_DRIVER: 'rls' }, 'schema tenancy'],
		] as const) {
			const environment = { ...DEPLOYED, APP_ENV, ...supplied };

			const app = composeDefinition(definition({ tenancy, database: resolveDatabaseOptions }));

			expect(() => app.checkEnvironment(environment)).toThrow(message);
			await expect(app.boot({ environment })).rejects.toThrow(message);
		}
	}
});

test('preflight and boot report independent configuration failures together before resolving the database', async () => {
	const base = definition();

	let databaseResolutions = 0;

	const app = composeDefinition({
		...base,
		tenancy: 'rls',
		auth: { ...base.auth, session: false, signedUrls: true },
		database: (env) => {
			databaseResolutions++;

			return { url: env.APP_DATABASE_URL ?? runtimeUrl };
		},
	});

	const environment = {
		...DEPLOYED,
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
		'OPERATIONS_DATABASE_URL',
		'REDIS_URL',
		'MAIL_HOST',
		'MAIL_FROM',
		'SIGNED_URL_SECRET',
	]) {
		expect(message).toContain(setting);
	}

	await expect(app.boot({ environment })).rejects.toMatchObject({ message });

	const invalid = { ...environment, PORT: 'eighty', RATE_LIMIT_PER_MINUTE: '12O' };

	expect(() => app.checkEnvironment(invalid)).toThrow(EnvValidationError);
	await expect(app.boot({ environment: invalid })).rejects.toMatchObject({
		name: 'EnvValidationError',
		issues: [
			expect.objectContaining({ name: 'PORT' }),
			expect.objectContaining({ name: 'RATE_LIMIT_PER_MINUTE' }),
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

	const app = composeDefinition(
		definition({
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
		MAIL_DRIVER: 'smtp',
		CACHE_DRIVER: 'redis',
		CUSTOM_DATABASE_URL: runtimeUrl.replace('/check', '/custom_check'),
		OPERATIONS_DATABASE_URL: runtimeUrl
			.replace('runtime:', 'operations:')
			.replace('/check', '/custom_check'),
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
	await expect(app.boot({ environment })).rejects.toBe(stopBeforeAcquisition);
	expect(read).toHaveLength(3);
	expect(read[1]).toEqual(read[0]);
	expect(read[1]).toBe(read[2]);
	expect(Object.isFrozen(read[1])).toBe(true);
	expect(publicTenancyCalls).toBe(1);
	await expect(
		app.boot({
			environment: { ...environment, CUSTOM_DATABASE_URL: 'mysql://hidden:secret@localhost/app' },
		}),
	).rejects.toThrow('Expected a postgres://');
});

test('a test boot rejects a custom resolver that ignores the test role', async () => {
	const selected = 'postgresql://test@localhost:5432/selected';

	const environment = {
		APP_ENV: 'test',
		NODE_ENV: 'test',
		APP_DATABASE_URL: selected,
		TEST_DATABASE_URL: selected,
	};

	const ignoredRole = composeDefinition(
		definition({
			database: () => ({ url: 'postgres://development@localhost/selected' }),
		}),
	);

	await expect(ignoredRole.boot({ environment })).rejects.toThrow(
		'database resolver must use TEST_DATABASE_URL',
	);
});

test('preflight validates pool options returned by custom database resolvers', async () => {
	for (const [options, message] of [
		[{ max: 0 }, 'pool max'],
		[{ poolTimeout: 0 }, 'poolTimeout'],
		[{ url: 'postgres://runtime:private@localhost:invalid/check' }, 'incomplete postgres: URL'],
	] as const) {
		const app = composeDefinition(
			definition({
				database: () => ({ url: runtimeUrl, ...options }),
			}),
		);

		expect(() => app.checkEnvironment(PRODUCTION)).toThrow(message);
		await expect(app.boot({ environment: PRODUCTION })).rejects.toThrow(message);
	}
});

test('resolved runtime credentials fail before factories, provisioning, migrations or acquisition', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-resolved-preflight-'));

	const application = join(root, 'src/app.ts');

	let current: ReturnType<typeof composeDefinition> | undefined;

	let booting: Readonly<Record<string, string | undefined>> = {};

	// The CLI reaches the composition below as it reaches an application's src/app.ts.
	const loaded = spyOn(loader, 'loadApplication').mockImplementation(async () => {
		if (!current) {
			throw new Error('No application composed yet.');
		}

		const composed = current;

		return {
			checkEnvironment: composed.checkEnvironment,
			boot: (options: Parameters<typeof composed.boot>[0]) =>
				composed.boot({ ...options, environment: booting }),
		} as unknown as ComposedApplication;
	});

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

				const app = composeDefinition(
					definition({
						root,
						tenancy: 'rls',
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
					...DEPLOYED,
					APP_ENV,
					OPERATIONS_DATABASE_URL: runtimeUrl.replace('runtime:', 'operations:'),
				};

				current = app;
				booting = environment;

				expect(() => app.checkEnvironment(environment)).toThrow(message);
				await expect(app.boot({ environment, migrate: true })).rejects.toThrow(message);
				await expect(secretsCheckCommand(environment, { root, application })).rejects.toThrow(
					message,
				);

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
		loaded.mockRestore();
		await rm(root, { force: true, recursive: true });
	}
});

test('composeDefinition rejects non-callable HTTP extension values before resolving services', () => {
	const base = definition({
		database: () => {
			throw new Error('must not resolve');
		},
	});

	for (const hook of ['beforeAuthentication', 'renderError'] as const) {
		expect(() =>
			Reflect.apply(composeDefinition, undefined, [{ ...base, http: { [hook]: true } }]),
		).toThrow(`The HTTP ${hook} extension must be a function.`);
	}
});

test('a stateless application refuses an auth factory that enables a session guard', async () => {
	const base = definition({ tenancy: 'none' });

	const app = composeDefinition({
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
		app.boot({
			environment: {
				APP_ENV: 'test',
				APP_DATABASE_URL: runtimeUrl,
				SESSION_SECRET: 'session-secret-for-auth-fixture-long-enough',
			},
		}),
	).rejects.toThrow('Expected auth services without a session guard.');
});

test('a selected capability with missing settings stops HTTP boots and the check in every environment', async () => {
	const capable = definition();

	const app = composeDefinition({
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
	await expect(app.boot({ environment: bare, mode: 'http' })).rejects.toThrow(new Error(expected));
	await expect(app.boot({ mode: 'http', environment: bare })).rejects.toThrow(new Error(expected));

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
	});

	const app = composeDefinition({
		...capable,
		auth: {
			...capable.auth,
			capabilities: { github: true, oidc: true, saml: true, scim: true },
		},
	});

	const bare = { ...PRODUCTION, SCIM_BEARER_TOKEN: '' };

	await expect(app.boot({ environment: bare })).rejects.toBe(stopBeforeAcquisition);

	for (const missing of [
		'set OAUTH_STATE_SECRET',
		'set SCIM_BEARER_TOKEN or SCIM_TENANT_TOKENS while SCIM is on',
		'set SAML_IDP_CERT, SAML_IDP_SSO_URL',
	]) {
		expect(() => app.checkEnvironment(bare)).toThrow(missing);
		await expect(app.boot({ environment: bare, mode: 'http' })).rejects.toThrow(missing);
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
		await expect(app.boot({ environment: { ...bare, ...present } })).rejects.toThrow(message);
	}
});

test('a definition that cannot be booted is refused where it is declared', () => {
	const refused = (overrides: Record<string, unknown>) => () =>
		composeDefinition(definition(overrides as Partial<AppDefinition<ApplicationAuthServices>>));

	expect(refused({ tenancy: 'schema' })).toThrow('Application tenancy must be none or rls.');
});

test.each(['not a url', 'ftp://example.test', 'https://user:pass@example.test'])(
	'APP_URL %s is refused by name',
	(APP_URL) => {
		expect(() => loadApplicationConfig({ DATABASE_URL: 'postgres://db/app', APP_URL })).toThrow(
			'APP_URL must be an HTTP(S) URL without credentials.',
		);
	},
);

test('a boot failure that aggregates errors keeps no URL password in any of them', () => {
	const failure = new AggregateError(
		[new Error('postgres://app:hunter22@db/shop refused')],
		'Boot failed.',
	);

	const [inner] = redacted(failure, {}).errors as Error[];

	expect(inner?.message).toContain('[redacted]');
	expect(inner?.message).not.toContain('hunter22');
});

test('a model with encrypted columns asks for the keyring without a boot', async () => {
	class Guest extends defineModel({
		table: 'guests',
		fields: { id: field.number(), passport: encrypted() },
	}) {}

	const app = composeDefinition(definition({ register: { models: [Guest] } }));

	const keyring = { KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

	await expect(app.checkModelKeys({ APP_ENV: 'local' })).rejects.toThrow(
		'Set KMS_ENCRYPTION_KEYRING: the Guest model declares encrypted columns.',
	);
	await expect(app.checkModelKeys({ APP_ENV: 'local', ...keyring })).resolves.toBeUndefined();
	await expect(
		composeDefinition(definition()).checkModelKeys({ APP_ENV: 'local' }),
	).resolves.toBeUndefined();
});
