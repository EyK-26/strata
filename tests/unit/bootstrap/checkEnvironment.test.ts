import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run as secretsCheck } from '#cli/commands/secretsCheck';
import * as loader from '#cli/loadApplication';
import { EnvValidationError } from '#core/config/envSchema';
import { defineModel, encrypted, field } from '#core/database/modelAuthoring';

import {
	composeApplication,
	type ComposedApplication,
} from '../../../src/bootstrap/application/compose';
import { loadApplicationConfig } from '../../../src/bootstrap/application/config';
import type { ApplicationInput } from '../../../src/bootstrap/application/definition';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import { redacted } from '../../../src/bootstrap/bootRefusal';
import { loadedCommands } from '../../helpers/commandLine';
import { User, WorkspaceUser } from '../../helpers/definedUser';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

const runtimeUrl =
	'postgresql://runtime:check-environment-secret-of-sufficient-length@127.0.0.1:1/check';

const accounts = { model: User, guards: ['api'], mfa: false } as const;

/** An application with accounts, and a mail driver only a boot past every check may create. */
function compose(overrides: Partial<ApplicationInput> = {}): ComposedApplication {
	return composeApplication(
		{
			name: 'test',
			auth: defineAuth({ ...accounts, model: overrides.tenancy ? WorkspaceUser : User }),
			mail: () => {
				throw new Error('checkEnvironment must not create a driver.');
			},
			...overrides,
		},
		{ root: tmpdir() },
	);
}

/** A production environment that passes every rule, without the settings under test. */
const PRODUCTION = Object.freeze({
	APP_ENV: 'production',
	API_TOKEN_DEFAULT_EXPIRY_DAYS: '30',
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

	const app = compose({ environmentSchema: settings });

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
	const { checkEnvironment } = compose({ tenancy: 'rls' });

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
			[undefined, { OPERATIONS_DATABASE_URL: operations }, 'only supported by RLS'],
			[undefined, { DB_POOL_MAX: '0' }, 'DB_POOL_MAX'],
			[undefined, { QUEUE_DRIVER: 'invalid' }, 'QUEUE_DRIVER'],
			[undefined, { TENANCY_DRIVER: 'rls' }, 'schema tenancy'],
		] as const) {
			const environment = { ...DEPLOYED, APP_ENV, ...supplied };

			const app = compose(tenancy ? { tenancy } : {});

			expect(() => app.checkEnvironment(environment)).toThrow(message);
			await expect(app.boot({ environment })).rejects.toThrow(message);
		}
	}
});

test('preflight and boot report independent configuration failures together before resolving the database', async () => {
	const app = compose({ tenancy: 'rls', mail: undefined });

	const environment = {
		...DEPLOYED,
		// Resolving it would fail on its own.
		APP_DATABASE_URL: 'mysql://hidden:secret@localhost/app',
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
});

test('driver factories share the frozen environment of a boot, and a check calls none', async () => {
	const read: Readonly<Record<string, string | undefined>>[] = [];

	const stopBeforeAcquisition = new Error('The storage driver is created before any connection.');

	const app = compose({
		tenancy: 'rls',
		mail: (env) => {
			read.push(env);

			return { send: async () => {} };
		},
		storage: (env) => {
			read.push(env);
			throw stopBeforeAcquisition;
		},
	});

	const environment = {
		...PRODUCTION,
		CACHE_DRIVER: 'redis',
		OPERATIONS_DATABASE_URL: runtimeUrl.replace('runtime:', 'operations:'),
	};

	app.checkEnvironment(environment);
	expect(read).toEqual([]);
	await expect(app.boot({ environment })).rejects.toBe(stopBeforeAcquisition);
	expect(read).toHaveLength(2);
	expect(read[0]).toBe(read[1]);
	expect(Object.isFrozen(read[0])).toBe(true);
	expect(read[0]).toMatchObject({ CACHE_DRIVER: 'redis', TENANCY_DRIVER: 'rls' });
	expect(read[0]?.DATABASE_URL).toBeUndefined();
});

test('a mode that cannot run refuses before the application creates a driver', async () => {
	const environment = { ...PRODUCTION, APP_ENV: 'local', REDIS_URL: undefined };

	await expect(compose().boot({ mode: 'worker', environment })).rejects.toThrow(
		'queue:work requires REDIS_URL.',
	);
});

test.each([
	['mysql://hidden:secret@localhost/app', 'Expected a postgres://'],
	['postgres://runtime:private@localhost:invalid/check', 'incomplete postgres: URL'],
])('preflight and boot refuse the connection string %s', async (APP_DATABASE_URL, message) => {
	const app = compose();

	const environment = { ...PRODUCTION, APP_DATABASE_URL };

	expect(() => app.checkEnvironment(environment)).toThrow(message);
	await expect(app.boot({ environment })).rejects.toThrow(message);
});

test.each([
	['http://127.0.0.1:3000', 'local', true, 'tenants.subdomains needs a domain name in APP_URL'],
	['http://[::1]:3000', 'local', true, 'tenants.subdomains needs a domain name in APP_URL'],
	['https://bad_host.example', 'production', false, 'Invalid tenant hostname'],
] as const)(
	'preflight and boot refuse an APP_URL of %s that names no workspace host',
	async (APP_URL, APP_ENV, subdomains, message) => {
		const app = compose({ tenancy: 'rls', tenants: { subdomains }, mail: undefined });

		const environment = {
			...PRODUCTION,
			APP_ENV,
			APP_URL,
			OPERATIONS_DATABASE_URL: runtimeUrl.replace('runtime:', 'operations:'),
		};

		expect(() => app.checkEnvironment(environment)).toThrow(message);
		await expect(app.boot({ environment })).rejects.toThrow(message);
		expect(() =>
			app.checkEnvironment({ ...environment, APP_URL: 'https://shop.example' }),
		).not.toThrow();
	},
);

test('a test boot refuses migrations by another login than the test database has', async () => {
	const selected = 'postgresql://test@localhost:5432/selected';

	const environment = {
		APP_ENV: 'test',
		NODE_ENV: 'test',
		APP_DATABASE_URL: selected,
		TEST_DATABASE_URL: selected,
		MIGRATION_DATABASE_URL: 'postgresql://development@localhost:5432/selected',
		TEST_MIGRATION_DATABASE_URL: 'postgresql://owner@localhost:5432/selected',
	};

	await expect(compose().boot({ environment })).rejects.toThrow(
		'Test migrations must use TEST_MIGRATION_DATABASE_URL.',
	);
});

test('resolved runtime credentials fail before factories, provisioning, migrations or acquisition', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-resolved-preflight-'));

	const application = join(root, 'src/app.ts');

	let current: ComposedApplication | undefined;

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
				const effects: string[] = [];

				const app = compose({
					tenancy: 'rls',
					mail: () => {
						effects.push('mail');

						return { send: async () => {} };
					},
				});

				const environment = {
					...DEPLOYED,
					APP_ENV,
					APP_DATABASE_URL: url,
					OPERATIONS_DATABASE_URL: runtimeUrl.replace('runtime:', 'operations:'),
				};

				current = app;
				booting = environment;

				expect(() => app.checkEnvironment(environment)).toThrow(message);
				await expect(app.boot({ environment, migrate: true })).rejects.toThrow(message);
				await expect(secretsCheck({ root, application }, { environment })).rejects.toThrow(message);

				const failed = await loadedCommands({ root, application })['outbox:failed']?.();

				if (!failed) {
					throw new Error('Missing outbox:failed command.');
				}

				await expect(Promise.resolve(failed())).rejects.toThrow(message);
				expect(effects).toEqual([]);
			}
		}
	} finally {
		loaded.mockRestore();
		await rm(root, { force: true, recursive: true });
	}
});

test('composeApplication rejects non-callable HTTP extension values before resolving services', () => {
	for (const hook of ['beforeAuthentication', 'renderError'] as const) {
		expect(() => compose({ http: { [hook]: true } as never })).toThrow(
			`The HTTP ${hook} extension must be a function.`,
		);
	}
});

/** Every sign-in and provisioning capability; browser sign-in needs a page frontend. */
const ENTERPRISE: Partial<ApplicationInput> = {
	frontend: 'react',
	auth: defineAuth({
		...accounts,
		guards: ['session', 'api'],
		github: true,
		oidc: true,
		saml: true,
		scim: true,
	}),
};

test('a selected capability with missing settings stops HTTP boots and the check in every environment', async () => {
	const app = compose(ENTERPRISE);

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
			'SCIM_BEARER_TOKEN',
		].map((name) => [
			name,
			/ISSUER|_URL$/.test(name) ? 'https://provider.example.test/path' : 'configured',
		]),
	);

	expect(() => app.checkEnvironment({ ...bare, ...configured })).not.toThrow();
	// A workspace map carries the single sign-on settings instead.
	expect(() =>
		app.checkEnvironment({
			...bare,
			GITHUB_CLIENT_ID: 'id',
			GITHUB_CLIENT_SECRET: 'secret',
			SCIM_BEARER_TOKEN: 'token',
			ENTERPRISE_SSO_WORKSPACES: JSON.stringify({
				1: {
					oidc: {
						OIDC_ISSUER: 'https://provider.example.test',
						OIDC_CLIENT_ID: 'id',
						OIDC_CLIENT_SECRET: 'secret',
						OIDC_REDIRECT_URI: 'https://app.example.test/auth/oidc/callback',
					},
					saml: {
						SAML_IDP_SSO_URL: 'https://provider.example.test/sso',
						SAML_IDP_CERT: 'certificate',
						SAML_SP_ENTITY_ID: 'entity',
						SAML_ACS_URL: 'https://app.example.test/auth/saml/acs',
						SAML_IDP_ISSUER: 'issuer',
					},
				},
			}),
		}),
	).not.toThrow();
});

test('only a boot that serves HTTP needs provider settings in production; what is present is checked', async () => {
	const stopBeforeAcquisition = new Error('Past the production checks.');

	const app = compose({
		...ENTERPRISE,
		mail: () => {
			throw stopBeforeAcquisition;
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

	const app = compose({ register: { models: [Guest] } });

	const keyring = { KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

	await expect(app.checkModelKeys({ APP_ENV: 'local' })).rejects.toThrow(
		'Set KMS_ENCRYPTION_KEYRING: the Guest model declares encrypted columns.',
	);
	await expect(app.checkModelKeys({ APP_ENV: 'local', ...keyring })).resolves.toBeUndefined();
	await expect(compose().checkModelKeys({ APP_ENV: 'local' })).resolves.toBeUndefined();
});

test.each([
	['a directory token', { SCIM_TENANT_TOKENS: `2:${'t'.repeat(48)}` }, 'workspace 2'],
	[
		'a single sign-on setting',
		{
			ENTERPRISE_SSO_WORKSPACES: JSON.stringify({ 2: { required: false } }),
		},
		'require workspace tenancy',
	],
])(
	'without workspaces %s for another workspace fails the check, as a start',
	(_, settings, message) => {
		const application = compose({
			auth: defineAuth({ ...accounts, scim: true, guards: ['api'] }),
		});

		expect(() =>
			application.checkEnvironment({ ...DEPLOYED, SCIM_BEARER_TOKEN: 'b'.repeat(48), ...settings }),
		).toThrow(message);
	},
);

test('a mailed link over http fails the check of a production environment', () => {
	const application = compose({
		auth: defineAuth({ ...accounts, links: { signIn: 'http://front.example.test/sign-in' } }),
	});

	expect(() => application.checkEnvironment(DEPLOYED)).toThrow(
		'must be an https URL in production',
	);
});

test('a rate limit window no timer holds fails the check, as a start', async () => {
	const app = compose();

	const environment = { ...DEPLOYED, LOGIN_RATE_LIMIT_WINDOW_SECONDS: '2147484' };

	const message = 'LOGIN_RATE_LIMIT_WINDOW_SECONDS';

	expect(() => app.checkEnvironment(environment)).toThrow(message);
	await expect(app.boot({ environment, mode: 'http' })).rejects.toThrow(message);
});
