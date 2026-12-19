import { afterEach, expect, spyOn, test } from 'bun:test';
import { tmpdir } from 'node:os';

import type { AppDefinition, ApplicationAuthServices } from '@getstrata/bootstrap/application';
import { createServiceToken } from '@getstrata/core/contracts/token';

import { defineApp } from '../../../src/bootstrap/application.ts';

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
		repositories: [],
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
	FEATURE_MFA: 'false',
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
		definition({ defaults: { MAIL_DRIVER: 'smtp', FEATURE_API_TOKENS: 'true' } }),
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

	expect(() => checkEnvironment(PRODUCTION)).toThrow('explicit OPERATIONS_DATABASE_URL');
	expect(() => checkEnvironment({ ...PRODUCTION, OPERATIONS_DATABASE_URL: runtimeUrl })).toThrow(
		'distinct PostgreSQL login role',
	);
	expect(() =>
		checkEnvironment({ ...PRODUCTION, OPERATIONS_DATABASE_URL: runtimeUrl + '_other' }),
	).toThrow('same PostgreSQL host');
});
