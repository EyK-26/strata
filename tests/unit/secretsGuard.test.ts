import { describe, expect, spyOn, test } from 'bun:test';

import { assertProductionSecrets as assertSecrets } from '#bootstrap/secretsGuard';

import { encryptionKeyring } from '../helpers/encryptionKeyring';

type Accounts = Parameters<typeof assertSecrets>[1]['accounts'];

/** Checks an environment, with what the application's auth configuration turns on. */
function assertProductionSecrets(
	env: Record<string, string | undefined>,
	accounts: Accounts = {},
	workspaces = false,
): void {
	assertSecrets(env, { accounts, workspaces });
}

/** Values every production fixture needs so the checks under test are reached. */
const PRODUCTION_BASELINE = {
	DATABASE_URL: 'postgres://app@db.internal/app',
	CSRF_SECRET: 'c'.repeat(32),
	TOKEN_HASH_PEPPER: 'p'.repeat(32),
	MAIL_DRIVER: 'smtp',
	MAIL_HOST: 'mail.example.test',
	MAIL_FROM: 'operator@example.test',
	REDIS_URL: 'rediss://cache.example.test',
	CACHE_DRIVER: 'redis',
	QUEUE_DRIVER: 'redis',
	STORAGE_DRIVER: 's3',
} as const;

describe('assertProductionSecrets', () => {
	test('allows the published SCIM test token outside production', () => {
		expect(() =>
			assertProductionSecrets(
				{ APP_ENV: 'local', SCIM_BEARER_TOKEN: 'strata-scim-test-token' },
				{ scim: true },
			),
		).not.toThrow();
	});

	test('blocks production startup without KMS key when encryptEmail is on', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
					AUTH_DEV_HEADERS: 'false',
					TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
					API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
				},
				{ token: false, encryptEmail: true },
			),
		).toThrow(/KMS_ENCRYPTION_KEYRING/);
	});

	test('blocks AUTH_DEV_HEADERS in production', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
				AUTH_DEV_HEADERS: 'true',
			}),
		).toThrow(/AUTH_DEV_HEADERS=false/);
	});

	test('runs when NODE_ENV=production even if APP_ENV is unset', () => {
		expect(() =>
			assertProductionSecrets({
				NODE_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'true',
			}),
		).toThrow(/AUTH_DEV_HEADERS=false/);
	});

	test('runs when APP_ENV is Production or an unrecognized value', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'Production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'true',
			}),
		).toThrow(/AUTH_DEV_HEADERS=false/);
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'prod',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'true',
			}),
		).toThrow(/AUTH_DEV_HEADERS=false/);
	});

	test('still skips known non-production APP_ENV values', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'local',
				AUTH_DEV_HEADERS: 'true',
			}),
		).not.toThrow();
	});

	test('runs when APP_ENV is staging', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'staging',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'true',
			}),
		).toThrow(/AUTH_DEV_HEADERS=false/);
	});

	test('blocks missing SAML_IDP_ISSUER when SAML is enabled in production', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					AUTH_DEV_HEADERS: 'false',
					FRONTEND_MODE: 'api',
					SAML_IDP_SSO_URL: 'https://idp.example.test/sso',
					SAML_IDP_CERT: 'cert',
					SAML_SP_ENTITY_ID: 'https://sp.example.test/metadata',
					SAML_ACS_URL: 'https://app.example/auth/saml/acs',
				},
				{ saml: true },
			),
		).toThrow(/SAML_IDP_ISSUER/);
	});

	test('requires a configured signature when SAML is enabled in production', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					AUTH_DEV_HEADERS: 'false',
					FRONTEND_MODE: 'api',
					OAUTH_STATE_SECRET: 'rotated-oauth-state-secret-0123456789',
					SAML_IDP_SSO_URL: 'https://idp.example.test/sso',
					SAML_IDP_CERT: 'cert',
					SAML_SP_ENTITY_ID: 'https://sp.example.test/metadata',
					SAML_ACS_URL: 'https://app.example/auth/saml/acs',
					SAML_IDP_ISSUER: 'https://idp.example.test/metadata',
					SAML_WANT_RESPONSE_SIGNED: 'false',
					SAML_WANT_ASSERTION_SIGNED: 'false',
				},
				{ saml: true },
			),
		).toThrow(/require a SAML response signature/);
	});

	test('blocks missing STRIPE_WEBHOOK_SECRET when billing is enabled in production', () => {
		expect(() =>
			assertSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
					AUTH_DEV_HEADERS: 'false',
					CORS_ALLOWED_ORIGINS: 'https://app.example.com',
					TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
					API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
				},
				{ workspaces: false, accounts: {}, billing: true },
			),
		).toThrow(/STRIPE_WEBHOOK_SECRET/);
	});

	test('blocks wildcard CORS in production', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
				AUTH_DEV_HEADERS: 'false',
				CORS_ALLOWED_ORIGINS: '*',
				TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
				API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
			}),
		).toThrow(/CORS_ALLOWED_ORIGINS/);
	});

	test('blocks missing token expiry policy in production', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
					AUTH_DEV_HEADERS: 'false',
					CORS_ALLOWED_ORIGINS: 'https://app.example.com',
					OAUTH_STATE_SECRET: 'rotated-oauth-state-secret-0123456789',
					TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
				},
				{ token: true },
			),
		).toThrow(/API_TOKEN_DEFAULT_EXPIRY_DAYS/);
	});

	test('blocks missing SESSION_SECRET when react is enabled in production', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
				AUTH_DEV_HEADERS: 'false',
				CORS_ALLOWED_ORIGINS: 'https://app.example.com',
				OAUTH_STATE_SECRET: 'rotated-oauth-state-secret-0123456789',
				TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
				API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
				FRONTEND_MODE: 'react',
			}),
		).toThrow(/SESSION_SECRET/);
	});

	test('allows production API mode without SESSION_SECRET', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
				AUTH_DEV_HEADERS: 'false',
				CORS_ALLOWED_ORIGINS: 'https://app.example.com',
				OAUTH_STATE_SECRET: 'rotated-oauth-state-secret-0123456789',
				TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
				API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
				FRONTEND_MODE: 'api',
			}),
		).not.toThrow();
	});

	test('does not require CORS or OAuth secrets just because API tokens exist', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					AUTH_DEV_HEADERS: 'false',
					TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
					API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
					FRONTEND_MODE: 'api',
				},
				{ token: true },
			),
		).not.toThrow();
	});

	test('allows a production React app without published test tokens', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				FRONTEND_MODE: 'react',
				AUTH_DEV_HEADERS: 'false',
				DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
				SESSION_SECRET: 'a'.repeat(32),
			}),
		).not.toThrow();
	});

	test('blocks a production React sibling app without SESSION_SECRET', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				FRONTEND_MODE: 'react',
				AUTH_DEV_HEADERS: 'false',
				DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
			}),
		).toThrow(/SESSION_SECRET/);
	});

	test('requires SESSION_SECRET for React cookie sessions', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				FRONTEND_MODE: 'react',
				AUTH_DEV_HEADERS: 'false',
				DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
			}),
		).toThrow(/SESSION_SECRET/);
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				FRONTEND_MODE: 'react',
				AUTH_DEV_HEADERS: 'false',
				DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
				SESSION_SECRET: 'a'.repeat(32),
			}),
		).not.toThrow();
	});

	test('blocks development workspace headers in production', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
				AUTH_DEV_HEADERS: 'false',
				WORKSPACE_DEV_HEADERS: 'true',
				CORS_ALLOWED_ORIGINS: 'https://app.example.com',
				OAUTH_STATE_SECRET: 'rotated-oauth-state-secret-0123456789',
				TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
				API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
			}),
		).toThrow(/WORKSPACE_DEV_HEADERS=false/);
	});

	test('allows a production environment with development workspace headers disabled', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				SCIM_BEARER_TOKEN: 'rotated-scim-token-0123456789abcdef',
				AUTH_DEV_HEADERS: 'false',
				WORKSPACE_DEV_HEADERS: 'false',
				CORS_ALLOWED_ORIGINS: 'https://app.example.com',
				OAUTH_STATE_SECRET: 'rotated-oauth-state-secret-0123456789',
				TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
				API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
			}),
		).not.toThrow();
	});

	test("blocks the generator's own placeholder secrets in production", () => {
		// These are long enough to pass the SESSION_SECRET length check, so before
		// 1.0.1 a generated .env booted in production unchanged.
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'false',
				FRONTEND_MODE: 'react',
				SESSION_SECRET: 'dev-session-secret-change-me-please-32ch',
			}),
		).toThrow(/replace the generated placeholder values for SESSION_SECRET/);
	});

	test('blocks the generated signed URL secret in production API apps', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'false',
				FRONTEND_MODE: 'api',
				SIGNED_URL_SECRET: 'dev-signed-url-secret-change-me-please-32ch',
			}),
		).toThrow(/replace the generated placeholder values for SIGNED_URL_SECRET/);
	});

	test('names every unrotated placeholder at once', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'false',
				TOKEN_HASH_PEPPER: 'dev-token-pepper-change-me',
				METRICS_TOKEN: 'dev-metrics-token-change-me',
				SCIM_BEARER_TOKEN: 'dev-scim-token-change-me',
			}),
		).toThrow(/TOKEN_HASH_PEPPER, METRICS_TOKEN, SCIM_BEARER_TOKEN/);
	});

	test('allows placeholder secrets outside production', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'local',
				SESSION_SECRET: 'dev-session-secret-change-me-please-32ch',
			}),
		).not.toThrow();
	});

	test('accepts rotated secrets of the same length', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'false',
				FRONTEND_MODE: 'react',
				SESSION_SECRET: 'a-real-rotated-session-secret-value-32ch',
			}),
		).not.toThrow();
	});

	test('blocks DATABASE_URL user postgres in an application with workspaces', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					AUTH_DEV_HEADERS: 'false',
					FRONTEND_MODE: 'api',
					DATABASE_URL: 'postgresql://postgres:rotated-superuser-secret@db.example/app',
				},
				{},
				true,
			),
		).toThrow(/DATABASE_URL must use a NOBYPASSRLS role, not postgres/);
	});

	test('blocks APP_DATABASE_URL user postgres even when DATABASE_URL is an app role', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					AUTH_DEV_HEADERS: 'false',
					FRONTEND_MODE: 'api',
					DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
					APP_DATABASE_URL: 'postgresql://postgres:rotated-superuser-secret@db.example/app',
				},
				{},
				true,
			),
		).toThrow(/APP_DATABASE_URL must use a NOBYPASSRLS role, not postgres/);
	});

	test('allows a superuser DATABASE_URL when APP_DATABASE_URL is the runtime role of an application with workspaces', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					AUTH_DEV_HEADERS: 'false',
					FRONTEND_MODE: 'api',
					OPERATIONS_DATABASE_URL:
						'postgresql://strata_operations:rotated-operations-secret@db.example/app',
					DATABASE_URL: 'postgresql://postgres:rotated-superuser-secret@localhost/strata_test',
					APP_DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@localhost/strata_test',
				},
				{},
				true,
			),
		).not.toThrow();
	});

	test('blocks generated change-me in DATABASE_URL in production', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'false',
				FRONTEND_MODE: 'api',
				DATABASE_URL: 'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/app',
			}),
		).toThrow(/replace the generated placeholder values for DATABASE_URL/);
	});

	test('blocks original and operations database placeholder credentials, including URL encoding', () => {
		for (const APP_ENV of ['production', 'staging']) {
			for (const name of ['DATABASE_URL', 'APP_DATABASE_URL', 'OPERATIONS_DATABASE_URL']) {
				for (const password of ['change-me', '%63hange-me']) {
					const url = `postgres://app:${password}@db.internal/app`;

					const failure = (() => {
						try {
							assertProductionSecrets({
								...PRODUCTION_BASELINE,
								APP_ENV,
								APP_URL: 'https://app.example',
								AUTH_DEV_HEADERS: 'false',
								[name]: url,
							});
						} catch (error) {
							return error;
						}
					})();

					expect(String(failure)).toContain(`placeholder values for ${name}`);
					expect(String(failure)).not.toContain(url);
				}
			}
		}
	});

	test('allows a NOBYPASSRLS DATABASE_URL in an application with workspaces', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					AUTH_DEV_HEADERS: 'false',
					FRONTEND_MODE: 'api',
					OPERATIONS_DATABASE_URL:
						'postgresql://strata_operations:rotated-operations-secret@db.example/app',
					DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
				},
				{},
				true,
			),
		).not.toThrow();
	});

	test('allows DATABASE_URL user postgres in an application without workspaces', () => {
		expect(() =>
			assertProductionSecrets({
				APP_ENV: 'production',
				...PRODUCTION_BASELINE,
				APP_URL: 'https://app.example',
				AUTH_DEV_HEADERS: 'false',
				FRONTEND_MODE: 'api',
				DATABASE_URL: 'postgresql://postgres:rotated-superuser-secret@db.example/app',
			}),
		).not.toThrow();
	});

	test('blocks an empty DATABASE_URL username in an application with workspaces', () => {
		expect(() =>
			assertProductionSecrets(
				{
					APP_ENV: 'production',
					...PRODUCTION_BASELINE,
					APP_URL: 'https://app.example',
					AUTH_DEV_HEADERS: 'false',
					FRONTEND_MODE: 'api',
					DATABASE_URL: 'postgres://localhost/getstrata',
				},
				{},
				true,
			),
		).toThrow(/must include a NOBYPASSRLS role username/);
	});

	test('blocks DATABASE_URL user deploy only after the live role check', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'production',
					DATABASE_URL: 'postgresql://deploy:rotated-secret@db.example/app',
				},
				async () => ({
					rolname: 'deploy',
					rolsuper: true,
					rolbypassrls: false,
					owns_rls_tables: false,
					has_privileged_membership: false,
				}),
			),
		).rejects.toThrow(/role deploy is rolsuper or rolbypassrls/);
	});

	test('blocks APP_DATABASE_URL user app when the live role has BYPASSRLS', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'production',
					DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
					APP_DATABASE_URL: 'postgresql://app:rotated-secret@db.example/app',
				},
				async () => ({
					rolname: 'app',
					rolsuper: false,
					rolbypassrls: true,
					owns_rls_tables: false,
					has_privileged_membership: false,
				}),
			),
		).rejects.toThrow(/APP_DATABASE_URL role app is rolsuper or rolbypassrls/);
	});

	test('allows a live NOBYPASSRLS role', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'production',
					DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
				},
				async () => ({
					rolname: 'strata_app',
					rolsuper: false,
					rolbypassrls: false,
					owns_rls_tables: false,
					has_privileged_membership: false,
				}),
			),
		).resolves.toBeUndefined();
	});

	test('warns when the live runtime role can create temporary tables', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		const live = (can_create_temp: boolean) => async () => ({
			rolname: 'strata_app',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership: false,
			can_create_temp,
		});

		const env = {
			APP_ENV: 'production',
			DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
		};

		try {
			await expect(assertRlsLiveDatabaseRole(env, live(false))).resolves.toBeUndefined();
			expect(warn).not.toHaveBeenCalled();
			await expect(assertRlsLiveDatabaseRole(env, live(true))).resolves.toBeUndefined();
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0])).toBe(
				'[database] DATABASE_URL role strata_app can create temporary tables in this database (TEMPORARY, usually through PUBLIC). Run the migrations, which revoke it, or REVOKE TEMPORARY ON DATABASE from PUBLIC and the role.',
			);
		} finally {
			warn.mockRestore();
		}
	});

	test('fails closed when the live role query throws', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'production',
					DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
				},
				async () => {
					throw new Error('connection refused');
				},
			),
		).rejects.toThrow(/could not inspect the live Postgres role/);
	});

	test('runs the live role check outside production and skips non-postgres URLs', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'local',
					DATABASE_URL: 'postgresql://postgres:postgres@localhost/strata_db',
				},
				async () => {
					throw new Error('should not inspect');
				},
			),
		).rejects.toThrow(/not postgres/);
		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'local',
					DATABASE_URL: 'postgresql://postgres:postgres@localhost/strata_test',
					APP_DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@localhost/strata_test',
				},
				async () => ({
					rolname: 'strata_app',
					rolsuper: false,
					rolbypassrls: false,
					owns_rls_tables: false,
					has_privileged_membership: false,
				}),
			),
		).resolves.toBeUndefined();
		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'local',
					DATABASE_URL: 'postgresql://deploy:rotated-secret@db.example/app',
				},
				async () => ({
					rolname: 'deploy',
					rolsuper: true,
					rolbypassrls: false,
					owns_rls_tables: false,
					has_privileged_membership: false,
				}),
			),
		).rejects.toThrow(/role deploy is rolsuper or rolbypassrls/);
		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'local',
					DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
				},
				async () => ({
					rolname: 'strata_app',
					rolsuper: false,
					rolbypassrls: false,
					owns_rls_tables: false,
					has_privileged_membership: false,
				}),
			),
		).resolves.toBeUndefined();
		await expect(
			assertRlsLiveDatabaseRole(
				{
					APP_ENV: 'production',
					DATABASE_URL: 'mysql://app:secret@localhost/app',
				},
				async () => {
					throw new Error('should not inspect');
				},
			),
		).resolves.toBeUndefined();
	});
});

describe('assertProductionSecrets APP_URL', () => {
	const base = {
		APP_ENV: 'production',
		...PRODUCTION_BASELINE,
		AUTH_DEV_HEADERS: 'false',
		FRONTEND_MODE: 'api',
	};

	test('blocks a missing, local, or malformed APP_URL', () => {
		for (const APP_URL of [undefined, '']) {
			expect(() => assertProductionSecrets({ ...base, APP_URL })).toThrow(
				'Missing required settings: APP_URL.',
			);
		}

		for (const APP_URL of [
			'http://localhost:3000',
			'http://127.0.0.1',
			'not a url',
			'ftp://app.example',
		]) {
			expect(() => assertProductionSecrets({ ...base, APP_URL })).toThrow(
				`APP_URL is "${APP_URL}"; set APP_URL to the public origin`,
			);
		}

		expect(() => assertProductionSecrets({ ...base, APP_URL: 'http://localhost:3000' })).toThrow(
			'localhost and IP loopback addresses are refused; http://app.localhost:PORT works',
		);
		for (const APP_URL of [
			'https://user:hunter2@app.example',
			'https://user:hunter2/x@app.example',
			'https://user:hunter2?x@app.example',
			'https:user:hunter2@app.example',
			'user:hunter2@app.example',
		]) {
			let message = '';

			try {
				assertProductionSecrets({ ...base, APP_URL });
			} catch (error) {
				message = String(error);
			}

			expect(message).toContain('APP_URL is an address with a user name or password;');
			expect(message).not.toContain('hunter2');
		}

		// The address the message offers for a trial passes.
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		try {
			expect(() =>
				assertProductionSecrets({ ...base, APP_URL: 'http://app.localhost:3000' }),
			).not.toThrow();
		} finally {
			warn.mockRestore();
		}
	});

	test('accepts a public origin and only warns about plain http', () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		try {
			expect(() =>
				assertProductionSecrets({ ...base, APP_URL: 'https://app.example.com' }),
			).not.toThrow();
			expect(warn).not.toHaveBeenCalled();
			expect(() =>
				assertProductionSecrets({ ...base, APP_URL: 'http://app.internal:8080/' }),
			).not.toThrow();
			expect(String(warn.mock.calls[0]?.[0])).toContain('APP_URL uses HTTP');
		} finally {
			warn.mockRestore();
		}
	});
});

describe('explicit live-role inspection boundary', () => {
	const target = {
		APP_ENV: 'local',
		APP_DATABASE_URL: 'postgresql://strata_app:rotated@db.example/app',
	};

	test('runtime omitted inspector fails closed for an applicable target', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		const untyped = assertRlsLiveDatabaseRole as unknown as (
			environment: typeof target,
		) => Promise<void>;

		await expect(untyped(target)).rejects.toThrow('could not inspect the live Postgres role');
	});
	for (const malformed of [
		{
			rolname: 'strata_app',
			rolsuper: false,
			rolbypassrls: false,
			has_privileged_membership: false,
		},
		...[undefined, null, 0, 'false', []].map((has_privileged_membership) => ({
			rolname: 'strata_app',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership,
		})),
		...[null, 0, 'false', []].map((owns_rls_tables) => ({
			rolname: 'strata_app',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables,
			has_privileged_membership: false,
		})),
		null,
		{},
		{ rolname: 'app' },
		{
			rolname: '',
			rolsuper: false,
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership: false,
		},
		{
			rolname: 'strata_app',
			rolsuper: 'false',
			rolbypassrls: false,
			owns_rls_tables: false,
			has_privileged_membership: false,
		},
		{
			rolname: 'strata_app',
			rolsuper: false,
			rolbypassrls: 'false',
			owns_rls_tables: false,
			has_privileged_membership: false,
		},
	]) {
		test(`fails closed for malformed inspector result ${JSON.stringify(malformed)}`, async () => {
			const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

			await expect(
				assertRlsLiveDatabaseRole(target, async () => malformed as never),
			).rejects.toThrow('could not inspect the live Postgres role');
		});
	}

	test('a complete inspection rejects privileged role membership', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		await expect(
			assertRlsLiveDatabaseRole(target, async () => ({
				rolname: 'strata_app',
				rolsuper: false,
				rolbypassrls: false,
				owns_rls_tables: false,
				has_privileged_membership: true,
			})),
		).rejects.toThrow('member of a privileged role');
	});

	test('a complete inspection rejects a login with RLS table ownership', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		await expect(
			assertRlsLiveDatabaseRole(target, async () => ({
				rolname: 'strata_app',
				rolsuper: false,
				rolbypassrls: false,
				owns_rls_tables: true,
				has_privileged_membership: false,
			})),
		).rejects.toThrow('owns RLS tables');
	});
	test('URL denylist runs before the selected inspector', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		let calls = 0;

		await expect(
			assertRlsLiveDatabaseRole(
				{ ...target, APP_DATABASE_URL: 'postgresql://postgres:secret@db.example/app' },
				async () => {
					calls++;
					throw new Error('inspector must not run');
				},
			),
		).rejects.toThrow(/not postgres/);
		expect(calls).toBe(0);
	});
	test('an inapplicable target does not query even when an untyped inspector is omitted', async () => {
		const { assertRlsLiveDatabaseRole } = await import('#bootstrap/secretsGuard');

		const untyped = assertRlsLiveDatabaseRole as unknown as (
			environment: Record<string, string>,
		) => Promise<void>;

		await expect(
			untyped({ DATABASE_URL: 'mysql://app:secret@localhost/app' }),
		).resolves.toBeUndefined();
	});
});

describe('production feature and token checks', () => {
	const base = {
		APP_ENV: 'production',
		...PRODUCTION_BASELINE,
		APP_URL: 'https://app.example',
		AUTH_DEV_HEADERS: 'false',
		FRONTEND_MODE: 'api',
	};

	const tokenAuth = {
		...base,
		TOKEN_HASH_PEPPER: 'rotated-token-pepper-0123456789abcdef',
		API_TOKEN_DEFAULT_EXPIRY_DAYS: '90',
	};

	test('the api guard alone enables the token checks', () => {
		expect(() =>
			assertProductionSecrets(
				{
					...base,
					API_TOKEN_DEFAULT_EXPIRY_DAYS: undefined,
				},
				{ token: true },
			),
		).toThrow(/API_TOKEN_DEFAULT_EXPIRY_DAYS/);
		expect(() =>
			assertProductionSecrets({ ...base, API_TOKEN_DEFAULT_EXPIRY_DAYS: undefined }),
		).not.toThrow();
		expect(() => assertProductionSecrets({ ...tokenAuth, TOKEN_HASH_PEPPER: '   ' })).toThrow(
			/Missing required settings: TOKEN_HASH_PEPPER\./,
		);
	});

	test('SCIM requires a configured, rotated SCIM bearer token', () => {
		expect(() =>
			assertProductionSecrets({ ...base, SCIM_BEARER_TOKEN: undefined }, { scim: true }),
		).toThrow(/set SCIM_BEARER_TOKEN or SCIM_WORKSPACE_TOKENS while SCIM is on/);
		expect(() =>
			assertProductionSecrets({ ...base, SCIM_BEARER_TOKEN: '  ' }, { scim: true }),
		).toThrow(/set SCIM_BEARER_TOKEN or SCIM_WORKSPACE_TOKENS while SCIM is on/);
		expect(() =>
			assertProductionSecrets(
				{
					...base,
					SCIM_BEARER_TOKEN: 'strata-scim-test-token',
				},
				{ scim: true },
			),
		).toThrow(/rotate SCIM_BEARER_TOKEN away from published test defaults/);

		expect(() =>
			assertProductionSecrets(
				{
					...base,
					SCIM_BEARER_TOKEN: 'rotated-scim-token-with-sufficient-length',
				},
				{ scim: true },
			),
		).not.toThrow();
	});

	test('MFA requires a keyring, and an application without it needs none', () => {
		expect(() => assertProductionSecrets(base, { mfa: true })).toThrow(
			'Set KMS_ENCRYPTION_KEYRING when encryptEmail, outbound webhooks, or MFA is enabled.',
		);
		expect(() => assertProductionSecrets(base, { mfa: false })).not.toThrow();
	});

	test('blocks unknown upload MIME types', () => {
		expect(() => assertProductionSecrets({ ...base, UPLOAD_ALLOW_UNKNOWN_MIME: 'true' })).toThrow(
			/UPLOAD_ALLOW_UNKNOWN_MIME=false/,
		);
	});

	test('every sign-in provider the application turns on requires OAUTH_STATE_SECRET', () => {
		const saml = {
			SAML_IDP_SSO_URL: 'https://idp.example/login',
			SAML_IDP_CERT: 'certificate',
			SAML_SP_ENTITY_ID: 'application',
			SAML_ACS_URL: 'https://app.example/auth/saml/acs',
			SAML_IDP_ISSUER: 'idp',
		};

		for (const accounts of [{ github: true }, { oidc: true }, { saml: true }]) {
			expect(() => assertProductionSecrets({ ...base, ...saml }, accounts)).toThrow(
				/set OAUTH_STATE_SECRET/,
			);
			expect(() =>
				assertProductionSecrets(
					{ ...base, ...saml, OAUTH_STATE_SECRET: 'rotated-state-secret-0123456789abcdef' },
					accounts,
				),
			).not.toThrow();
		}
	});

	test('warns when SIEM export is enabled without a destination', () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		try {
			expect(() => assertProductionSecrets({ ...base, FEATURE_SIEM_EXPORT: 'true' })).not.toThrow();
			expect(String(warn.mock.calls[0]?.[0])).toContain('SIEM_EXPORT_URL is not configured');
			warn.mockClear();
			assertProductionSecrets({
				...base,
				FEATURE_SIEM_EXPORT: 'true',
				SIEM_EXPORT_URL: 'https://siem.example',
			});
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	test('refuses AUTH_DEV_HEADERS only when it turns the headers on', () => {
		for (const AUTH_DEV_HEADERS of [undefined, '', 'false']) {
			expect(() => assertProductionSecrets({ ...base, AUTH_DEV_HEADERS })).not.toThrow();
		}
	});

	test.each([false, true])(
		'accepts a non-PostgreSQL runtime URL without a role check, with workspaces: %s',
		(workspaces) => {
			expect(() =>
				assertProductionSecrets(
					{
						...base,
						DATABASE_URL: 'mysql://app:secret@localhost/app',
						OPERATIONS_DATABASE_URL:
							'postgresql://strata_operations:rotated-operations-secret@db.example/app',
					},
					{},
					workspaces,
				),
			).not.toThrow();
		},
	);

	test('with workspaces, a runtime URL that is not set is reported once, as a missing setting', () => {
		expect(() => assertProductionSecrets({ ...base, DATABASE_URL: undefined }, {}, true)).toThrow(
			/^Missing required settings: DATABASE_URL, OPERATIONS_DATABASE_URL\. Set them in [^:]+$/,
		);
	});
});

describe('production key strength, pepper and mail', () => {
	const valid = {
		...PRODUCTION_BASELINE,
		APP_ENV: 'production',
		APP_URL: 'https://app.example',
		AUTH_DEV_HEADERS: 'false',
		FRONTEND_MODE: 'api',
		SESSION_SECRET: 's'.repeat(32),
		SIGNED_URL_SECRET: 'u'.repeat(32),
		OAUTH_STATE_SECRET: 'o'.repeat(32),
		CSRF_SECRET: 'c'.repeat(32),
		KMS_ENCRYPTION_KEYRING: encryptionKeyring('a'.repeat(64)),
	};

	test('passes with a fully valid production fixture', () => {
		expect(() => assertProductionSecrets(valid)).not.toThrow();
	});

	for (const name of [
		'SIGNED_URL_SECRET',
		'OAUTH_STATE_SECRET',
		'CSRF_SECRET',
		'SESSION_SECRET',
		'TOKEN_HASH_PEPPER',
	] as const) {
		test(`${name} must be at least 32 characters`, () => {
			expect(() => assertProductionSecrets({ ...valid, [name]: 'x'.repeat(31) })).toThrow(
				new RegExp(`${name} must be at least 32 characters`),
			);
			expect(() => assertProductionSecrets({ ...valid, [name]: 'x'.repeat(32) })).not.toThrow();
		});
	}

	for (const name of ['METRICS_TOKEN', 'SCIM_BEARER_TOKEN'] as const) {
		test(`${name} must be at least 32 characters when configured`, () => {
			const configured = { scim: name === 'SCIM_BEARER_TOKEN' };

			expect(() =>
				assertProductionSecrets({ ...valid, [name]: 'x'.repeat(31) }, configured),
			).toThrow(new RegExp(`${name} must be at least 32 characters`));
			expect(() =>
				assertProductionSecrets({ ...valid, [name]: 'x'.repeat(32) }, configured),
			).not.toThrow();
			expect(() =>
				assertProductionSecrets({ ...valid, [name]: 'x'.repeat(33) }, configured),
			).not.toThrow();
		});
	}

	test('each SCIM_WORKSPACE_TOKENS token must be at least 32 characters', () => {
		const scim = { ...valid, SCIM_BEARER_TOKEN: undefined };

		const tooShort = /SCIM_WORKSPACE_TOKENS token for workspace 2 must be at least 32 characters/;

		for (const [length, refused] of [
			[31, true],
			[32, false],
			[33, false],
		] as const) {
			for (const mapping of [
				`2:${'t'.repeat(length)}`,
				`1:${'a'.repeat(32)},2:${'t'.repeat(length)}`,
				` 2 : ${'t'.repeat(length)} `,
			]) {
				const boot = () =>
					assertProductionSecrets({ ...scim, SCIM_WORKSPACE_TOKENS: mapping }, { scim: true });

				if (refused) {
					expect(boot, mapping).toThrow(tooShort);
				} else {
					expect(boot, mapping).not.toThrow();
				}
			}
		}

		// A strong shared token does not excuse a weak workspace token.
		expect(() =>
			assertProductionSecrets(
				{
					...scim,
					SCIM_BEARER_TOKEN: 'b'.repeat(48),
					SCIM_WORKSPACE_TOKENS: `2:${'t'.repeat(31)}`,
				},
				{ scim: true },
			),
		).toThrow(tooShort);
		// The minimum applies only where SCIM is enabled.
		expect(() =>
			assertProductionSecrets(
				{ ...valid, SCIM_WORKSPACE_TOKENS: `2:${'t'.repeat(31)}` },
				{ scim: false },
			),
		).not.toThrow();
	});

	test('requires TOKEN_HASH_PEPPER for a cookie app without API tokens', () => {
		expect(() => assertProductionSecrets({ ...valid, TOKEN_HASH_PEPPER: undefined })).toThrow(
			/Missing required settings: TOKEN_HASH_PEPPER\./,
		);
	});

	test('rejects published encryption keys in hex, uppercase and base64', () => {
		const hex = '0123456789abcdef'.repeat(4);

		for (const key of [hex, hex.toUpperCase(), Buffer.from(hex, 'hex').toString('base64')]) {
			expect(() =>
				assertProductionSecrets({
					...valid,
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(key),
				}),
			).toThrow(/active KMS_ENCRYPTION_KEYRING key is the published example key/);
		}
	});

	test('rejects published lookup keys and key reuse without warning or exposing material', () => {
		const published = '0123456789abcdef'.repeat(4);

		const generated = 'a'.repeat(64);

		const keyring = (lookupKey: string) =>
			JSON.stringify({
				version: 2,
				activeKeyId: 'k1',
				encryptionKeys: { k1: generated },
				lookupKey,
			});

		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		try {
			expect(() =>
				assertProductionSecrets({
					...valid,
					KMS_ENCRYPTION_KEYRING: keyring(published),
				}),
			).toThrow(/uses a published lookup key/);
			expect(() =>
				assertProductionSecrets({
					...valid,
					KMS_ENCRYPTION_KEYRING: keyring('b'.repeat(64)),
				}),
			).not.toThrow();
			for (const KMS_ENCRYPTION_KEYRING of ['not json', 'null', keyring(generated)]) {
				expect(() => assertProductionSecrets({ ...valid, KMS_ENCRYPTION_KEYRING })).toThrow(
					'Invalid KMS_ENCRYPTION_KEYRING configuration.',
				);
			}

			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	test('accepts only smtp, or log with the explicit opt-in', () => {
		for (const MAIL_DRIVER of [undefined, '  ']) {
			expect(() => assertProductionSecrets({ ...valid, MAIL_DRIVER })).toThrow(
				'Missing required settings: MAIL_DRIVER.',
			);
		}

		for (const MAIL_DRIVER of ['log', 'smpt', 'ses']) {
			expect(() => assertProductionSecrets({ ...valid, MAIL_DRIVER })).toThrow(
				/Set MAIL_DRIVER=smtp/,
			);
		}

		expect(() => assertProductionSecrets({ ...valid, MAIL_DRIVER: 'smpt' })).toThrow(
			/MAIL_DRIVER is "smpt"/,
		);
		expect(() => assertProductionSecrets({ ...valid, MAIL_DRIVER: 'smtp' })).not.toThrow();
		expect(() =>
			assertProductionSecrets({
				...valid,
				MAIL_DRIVER: 'log',
				MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
			}),
		).not.toThrow();
	});

	test('warns, without throwing, about single-process cache and queue drivers', () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		try {
			expect(() => assertProductionSecrets({ ...valid, CACHE_DRIVER: 'array' })).not.toThrow();
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0])).toContain('CACHE_DRIVER is array');
			warn.mockClear();
			expect(() => assertProductionSecrets({ ...valid, QUEUE_DRIVER: 'sync' })).not.toThrow();
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0])).toContain('QUEUE_DRIVER is sync');
			warn.mockClear();

			assertProductionSecrets({ ...valid, CACHE_DRIVER: 'redis', QUEUE_DRIVER: 'redis' });
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	test('warns that a log mail driver let into production delivers nothing', () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		try {
			assertProductionSecrets({
				...valid,
				MAIL_DRIVER: 'log',
				MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
			});
			expect(warn.mock.calls.map(([line]) => String(line)).join()).toContain('MAIL_DRIVER is log');
		} finally {
			warn.mockRestore();
		}
	});

	test('warns about local storage only in production', () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		try {
			expect(() => assertProductionSecrets({ ...valid, STORAGE_DRIVER: 'local' })).not.toThrow();
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0])).toContain('STORAGE_DRIVER is local');
			warn.mockClear();

			assertProductionSecrets({ ...valid, STORAGE_DRIVER: 's3' });
			assertProductionSecrets({ ...valid, APP_ENV: 'local', STORAGE_DRIVER: 'local' });
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
});

describe('one production error for every problem', () => {
	test('a production boot with no settings names every missing variable at once', () => {
		expect(() => assertProductionSecrets({ APP_ENV: 'production' }, { mfa: true })).toThrow(
			[
				'Production startup blocked by 2 problems; fix them all before restarting:',
				'  - Missing required settings: DATABASE_URL, TOKEN_HASH_PEPPER, CSRF_SECRET, QUEUE_DRIVER, CACHE_DRIVER, MAIL_DRIVER, STORAGE_DRIVER, APP_URL. Set them in .env (see .env.example) or the environment.',
				'  - Set KMS_ENCRYPTION_KEYRING when encryptEmail, outbound webhooks, or MFA is enabled.',
			].join('\n'),
		);
	});

	test('a factory waives its driver, and an application without auth needs no pepper', () => {
		const ready = {
			APP_ENV: 'production',
			...PRODUCTION_BASELINE,
			APP_URL: 'https://app.example',
			FRONTEND_MODE: 'api',
		};

		const without = {
			...ready,
			MAIL_DRIVER: undefined,
			STORAGE_DRIVER: undefined,
			TOKEN_HASH_PEPPER: undefined,
			CSRF_SECRET: undefined,
		};

		expect(() =>
			assertSecrets(without, {
				workspaces: false,
				customMail: true,
				customStorage: true,
				auth: false,
				csrf: false,
				accounts: {},
			}),
		).not.toThrow();
		expect(() =>
			assertSecrets(without, { workspaces: false, auth: false, csrf: false, accounts: {} }),
		).toThrow('Missing required settings: MAIL_DRIVER, STORAGE_DRIVER.');
	});

	test('an API-only app is told to set CSRF_SECRET; a browser app is told SESSION_SECRET once', () => {
		const ready = {
			APP_ENV: 'production',
			...PRODUCTION_BASELINE,
			APP_URL: 'https://app.example',
			AUTH_DEV_HEADERS: 'false',
		};

		const { CSRF_SECRET: _csrf, ...withoutCsrf } = ready;

		expect(() => assertProductionSecrets({ ...withoutCsrf, FRONTEND_MODE: 'api' })).toThrow(
			'Missing required settings: CSRF_SECRET.',
		);
		expect(() => assertProductionSecrets({ ...withoutCsrf, FRONTEND_MODE: 'react' })).toThrow(
			'Missing required settings: SESSION_SECRET.',
		);
		expect(() => assertProductionSecrets({ ...ready, FRONTEND_MODE: 'api' })).not.toThrow();
		expect(() =>
			assertProductionSecrets({
				...withoutCsrf,
				FRONTEND_MODE: 'api',
				SESSION_SECRET: 's'.repeat(32),
			}),
		).not.toThrow();
	});

	test('a single problem is thrown unchanged, and an invalid keyring is listed with the rest', () => {
		const ready = {
			APP_ENV: 'production',
			...PRODUCTION_BASELINE,
			APP_URL: 'https://app.example',
			AUTH_DEV_HEADERS: 'false',
		};

		let single: unknown;

		try {
			assertProductionSecrets({ ...ready, KMS_ENCRYPTION_KEYRING: '{' });
		} catch (error) {
			single = error;
		}

		let listed: unknown;

		try {
			assertProductionSecrets({
				...ready,
				KMS_ENCRYPTION_KEYRING: '{',
				WORKSPACE_DEV_HEADERS: 'true',
			});
		} catch (error) {
			listed = error;
		}

		expect(Error.isError(single)).toBe(true);
		expect(Error.isError(listed)).toBe(true);

		if (!Error.isError(single) || !Error.isError(listed)) {
			throw new Error('Expected both calls to throw.');
		}

		expect(listed.message).toBe(
			[
				'Production startup blocked by 2 problems; fix them all before restarting:',
				`  - ${single.message}`,
				'  - set WORKSPACE_DEV_HEADERS=false.',
			].join('\n'),
		);
	});
});

test.each(['production', 'staging'])(
	'%s preflight checks credential placeholders and independent feature requirements',
	(APP_ENV) => {
		const env = {
			...PRODUCTION_BASELINE,
			APP_ENV,
			APP_URL: 'https://app.example.test',
			AUTH_DEV_HEADERS: 'false',
			DATABASE_URL: 'postgresql://runtime:private@db.example.test/app',
			CSRF_SECRET: 'dev-csrf-change-me-private-32-chars',
			REDIS_URL: 'rediss://:dev-redis-%63hange-me@cache.example.test',
			REDIS_PASSWORD: 'dev-redis-change-me',
			MAIL_HOST: undefined,
			MAIL_FROM: undefined,
		};

		const options = { signedUrls: true, workspaces: true, accounts: {} };

		expect(() => assertSecrets(env, options)).toThrow(
			/OPERATIONS_DATABASE_URL.*MAIL_HOST.*MAIL_FROM.*SIGNED_URL_SECRET/,
		);
		expect(() =>
			assertSecrets(
				{
					...env,
					OPERATIONS_DATABASE_URL:
						'postgresql://operations:dev-ops-%63hange-me@db.example.test/app',
				},
				options,
			),
		).toThrow(/CSRF_SECRET.*REDIS_URL.*REDIS_PASSWORD.*OPERATIONS_DATABASE_URL/);

		try {
			assertSecrets(env, options);
			throw new Error('Production configuration passed unexpectedly.');
		} catch (error) {
			expect(String(error)).not.toContain('dev-csrf');
			expect(String(error)).not.toContain('cache.example.test');
		}
	},
);

test('production secrets check validates each workspace OIDC connection using the runtime rules', () => {
	const oidc = {
		OIDC_ISSUER: 'https://directory.example.test/team',
		OIDC_CLIENT_ID: 'web-application',
		OIDC_CLIENT_SECRET: 'directory-application-credential',
		OIDC_REDIRECT_URI: 'https://app.example.test/auth/oidc/callback',
	};

	const check = (oidc: Record<string, string>) =>
		assertProductionSecrets(
			{
				...PRODUCTION_BASELINE,
				APP_ENV: 'production',
				APP_URL: 'https://app.example.test',
				AUTH_DEV_HEADERS: 'false',
				FRONTEND_MODE: 'api',
				OAUTH_STATE_SECRET: 'rotated-oauth-state-secret-0123456789',
				ENTERPRISE_SSO_WORKSPACES: JSON.stringify({ 7: { oidc, required: true } }),
			},
			{ oidc: true },
		);

	expect(() => check(oidc)).not.toThrow();
	expect(() => check({ ...oidc, OIDC_CLIENT_SECRET: 'oidc-client-change-me' })).toThrow(
		'OIDC_CLIENT_SECRET',
	);
	expect(() => check({ ...oidc, OIDC_ISSUER: 'https://127.0.0.1' })).toThrow(
		'current network policy',
	);
});

test('a workspace map is checked for each sign-in method the application turns on', () => {
	const check = (method: 'oidc' | 'saml') => () =>
		assertProductionSecrets(
			{
				...PRODUCTION_BASELINE,
				APP_ENV: 'production',
				APP_URL: 'https://app.example.test',
				OAUTH_STATE_SECRET: 'rotated-oauth-state-secret-0123456789',
				ENTERPRISE_SSO_WORKSPACES: JSON.stringify({ 1: { [method]: {} } }),
			},
			{ [method]: true },
		);

	expect(check('saml')).toThrow('SAML requires');
	expect(check('oidc')).toThrow('Workspace 1 OIDC requires issuer');
});

describe('enabled features in production', () => {
	const complete = {
		APP_ENV: 'production',
		...PRODUCTION_BASELINE,
		APP_URL: 'https://app.example',
		SESSION_SECRET: 's'.repeat(32),
	};

	const cases: ReadonlyArray<
		readonly [
			feature: string,
			controls: Omit<Parameters<typeof assertSecrets>[1], 'workspaces'>,
			setting: string,
		]
	> = [
		['MFA', { accounts: { mfa: true } }, 'KMS_ENCRYPTION_KEYRING'],
		['encrypted email', { accounts: { encryptEmail: true } }, 'KMS_ENCRYPTION_KEYRING'],
		['outbound webhooks', { accounts: {}, webhooks: true }, 'KMS_ENCRYPTION_KEYRING'],
		['API tokens', { accounts: { token: true } }, 'API_TOKEN_DEFAULT_EXPIRY_DAYS'],
		['SCIM', { accounts: { scim: true } }, 'SCIM_BEARER_TOKEN'],
		['GitHub sign-in', { accounts: { github: true } }, 'OAUTH_STATE_SECRET'],
		['OIDC sign-in', { accounts: { oidc: true } }, 'OAUTH_STATE_SECRET'],
		['SAML sign-in', { accounts: { saml: true } }, 'SAML_IDP_CERT'],
		['billing', { accounts: {}, billing: true }, 'STRIPE_WEBHOOK_SECRET'],
		['signed URLs', { accounts: {}, signedUrls: true, csrf: false }, 'SIGNED_URL_SECRET'],
	];

	for (const [feature, controls, setting] of cases) {
		test(`refuses ${feature} without ${setting}`, () => {
			const { SESSION_SECRET: _session, ...withoutSession } = complete;

			const env = setting === 'SIGNED_URL_SECRET' ? withoutSession : complete;

			expect(() =>
				assertSecrets({ ...env, FRONTEND_MODE: 'api' }, { workspaces: false, ...controls }),
			).toThrow(setting);
		});
	}

	const published = 'strata-scim-test-token';

	for (const [name, tokens] of [
		['SCIM_BEARER_TOKEN', { SCIM_BEARER_TOKEN: published }],
		['SCIM_WORKSPACE_TOKENS', { SCIM_WORKSPACE_TOKENS: `7:${published}` }],
	] as const) {
		test(`refuses the published SCIM test token in ${name}`, () => {
			expect(() =>
				assertSecrets({ ...complete, ...tokens }, { workspaces: false, accounts: { scim: true } }),
			).toThrow('rotate SCIM_BEARER_TOKEN away from published test defaults');
		});
	}
});

describe('REDIS_URL in production', () => {
	for (const url of [
		'cache.example.test:6379',
		'https://cache.example.test',
		'redis://u:%zz@host',
	]) {
		test(`refuses ${JSON.stringify(url)} without repeating it`, () => {
			let failure: unknown;

			try {
				assertProductionSecrets({ APP_ENV: 'production', REDIS_URL: url });
			} catch (error) {
				failure = error;
			}

			expect(String(failure)).toContain('REDIS_URL must be a complete redis:// or rediss:// URL.');
			expect(String(failure)).not.toContain(url);
		});
	}
});
