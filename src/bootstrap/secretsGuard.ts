import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { envFlagEnabled, isProductionEnv } from '#core/runtime/appEnv';
import { isViewsMode, parseFrontendMode } from '#core/runtime/frontendMode';
import { createScimTokenResolver, parseScimTenantTokens } from '#core/security/scimTenantTokens';
import {
	assertPostgresRoleCannotBypassRls,
	isPostgresUrl,
	type LivePostgresRole,
	postgresRoleWarnings,
	postgresUrlUsername,
} from '#core/tenant/enableTenantRls';
import { isRlsTenancy } from '#core/tenant/tenancyConfig';

import type { AccountCapabilityFlags } from './auth/accounts';
import { createEnterpriseConfig } from './auth/enterpriseConfig';
import { assertNoPlaceholderSecrets } from './credentialPlaceholders';

/** Published test-token strings that must never ship in production. */
const PUBLISHED_TEST_ADMIN_API_TOKEN = 'strata-admin-test-token';

const PUBLISHED_TEST_MEMBER_API_TOKEN = 'strata-member-test-token';

const PUBLISHED_TEST_SCIM_BEARER_TOKEN = 'strata-scim-test-token';

/** Minimum length of every HMAC key: shorter keys can be cracked offline from one signed value. */
const MIN_SECRET_LENGTH = 32;

/** HMAC keys: each one that is set must be at least MIN_SECRET_LENGTH characters. */
const HMAC_SECRETS = [
	'SESSION_SECRET',
	'TOKEN_HASH_PEPPER',
	'SIGNED_URL_SECRET',
	'OAUTH_STATE_SECRET',
	'CSRF_SECRET',
] as const;

/** Bearer tokens must have the same minimum strength as signing secrets. */
const BEARER_SECRETS = ['METRICS_TOKEN'] as const;

/** Example encryption keys published in framework and generator sources (hex). */
const PUBLISHED_ENCRYPTION_KEYS = new Set([
	'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
]);

/** Compares decoded bytes, so the base64 spelling of a published key is caught too. */
function isPublishedEncryptionKey(raw: string): boolean {
	const bytes = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');

	return PUBLISHED_ENCRYPTION_KEYS.has(bytes.toString('hex'));
}

const PUBLISHED_TEST_TOKENS = new Set([
	PUBLISHED_TEST_ADMIN_API_TOKEN,
	PUBLISHED_TEST_MEMBER_API_TOKEN,
]);

const PUBLISHED_TEST_SCIM_TOKENS = new Set([PUBLISHED_TEST_SCIM_BEARER_TOKEN]);

/** PostgreSQL roles that skip FORCE RLS. */
const RLS_BYPASS_DATABASE_USERS = new Set(['postgres', 'root']);

/** Every absent setting is named in one message, so one edit supplies them all. */
function missingMessage(names: readonly string[]): string {
	return `Missing required settings: ${names.join(', ')}. Set them in .env (see .env.example) or the environment.`;
}

function missingSettings(...names: string[]): Error {
	return Object.assign(new Error(missingMessage(names)), { settings: names });
}

function namedSettings(failure: unknown): readonly string[] {
	return failure instanceof Error && 'settings' in failure && Array.isArray(failure.settings)
		? failure.settings
		: [];
}

function assertRedisUrl(env: Readonly<Record<string, string | undefined>>): void {
	const value = env.REDIS_URL?.trim();

	if (!value) {
		return;
	}

	try {
		const url = new URL(value);

		if ((url.protocol === 'redis:' || url.protocol === 'rediss:') && url.hostname) {
			decodeURIComponent(url.username);
			decodeURIComponent(url.password);

			return;
		}
	} catch {
		// Use a diagnostic that cannot echo URL credentials.
	}

	throw new TypeError('REDIS_URL must be a complete redis:// or rediss:// URL.');
}

function isTokenAuthEnabled(env: Record<string, string | undefined>): boolean {
	return Boolean(env.ADMIN_API_TOKEN?.trim()) || Boolean(env.MEMBER_API_TOKEN?.trim());
}

function isOAuthEnabled(env: Record<string, string | undefined>): boolean {
	return (
		Boolean(env.GITHUB_CLIENT_ID?.trim()) ||
		Boolean(env.OIDC_ISSUER?.trim()) ||
		Boolean(env.SAML_IDP_SSO_URL?.trim())
	);
}

function isCorsConfigured(env: Record<string, string | undefined>): boolean {
	return env.CORS_ALLOWED_ORIGINS !== undefined;
}

function assertAuthDevHeadersDisabled(env: Record<string, string | undefined>): void {
	if (env.AUTH_DEV_HEADERS === 'true') {
		throw new Error(
			'Production startup blocked: set AUTH_DEV_HEADERS=false to disable development auth headers.',
		);
	}
}

function assertSessionSecret(env: Record<string, string | undefined>): void {
	if (!env.SESSION_SECRET?.trim()) {
		throw missingSettings('SESSION_SECRET');
	}
}

/** Each HMAC key that is set must be long enough to resist offline guessing. */
function assertSecretLengths(env: Record<string, string | undefined>): void {
	const weak = [...HMAC_SECRETS, ...BEARER_SECRETS].filter((name) => {
		const value = env[name]?.trim() ?? '';

		return value !== '' && value.length < MIN_SECRET_LENGTH;
	});

	if (weak.length > 0) {
		throw new Error(
			`Production startup blocked: ${weak.join(', ')} must be at least ${MIN_SECRET_LENGTH} characters. Generate one with \`openssl rand -base64 48\`.`,
		);
	}
}

/** Accounts hash reset and verification tokens and recovery codes with the pepper. */
function assertTokenPepper(env: Record<string, string | undefined>): void {
	if (!env.TOKEN_HASH_PEPPER?.trim()) {
		throw missingSettings('TOKEN_HASH_PEPPER');
	}
}

/** The raw key values of a keyring that `resolveFieldEncryptionKeyring` has already accepted. */
function keyringKeys(raw: string | undefined): { active: unknown; lookup: unknown[] } {
	if (raw === undefined) {
		return { active: undefined, lookup: [] };
	}

	const config = new Map<string, unknown>(Object.entries(JSON.parse(raw)));

	const keys = new Map<string, unknown>(Object.entries(config.get('encryptionKeys') ?? {}));

	return {
		active: keys.get(String(config.get('activeKeyId'))),
		lookup: [config.get('lookupKey')],
	};
}

/** The published example key decrypts anything it encrypted; never encrypt new data with it. */
function assertEncryptionKeys(env: Record<string, string | undefined>): void {
	const published = (value: unknown) =>
		typeof value === 'string' && isPublishedEncryptionKey(value.trim());

	const { active, lookup } = keyringKeys(env.KMS_ENCRYPTION_KEYRING);

	if (published(active)) {
		throw new Error(
			'Production startup blocked: the active KMS_ENCRYPTION_KEYRING key is the published example key. Add a generated key and make it active.',
		);
	}

	if (lookup.some(published)) {
		throw new Error(
			'Production startup blocked: KMS_ENCRYPTION_KEYRING uses a published lookup key. Generate a separate private lookup key.',
		);
	}
}

/** Production mail must use a real driver and protect SMTP delivery. */
function assertMailDelivers(env: Record<string, string | undefined>): void {
	const driver = env.MAIL_DRIVER?.trim() ?? '';

	// An unset driver is one of the missing settings.
	if (!driver) {
		return;
	}

	if (driver === 'smtp' && envFlagEnabled(env.MAIL_ALLOW_INSECURE_LOCAL)) {
		throw new Error('Production startup blocked: MAIL_ALLOW_INSECURE_LOCAL must be false.');
	}

	if (driver === 'smtp' || (driver === 'log' && envFlagEnabled(env.MAIL_ALLOW_LOG_IN_PRODUCTION))) {
		return;
	}

	throw new Error(
		`Production startup blocked: MAIL_DRIVER is "${driver}". Set MAIL_DRIVER=smtp. The log driver writes mail to stdout: keep MAIL_DRIVER=log with MAIL_ALLOW_LOG_IN_PRODUCTION=true only when the app sends no mail or sends it through an injected Mailer.`,
	);
}

/** Defaults that work in production on one replica but lose work or go stale on several. */
function warnSingleProcessDrivers(env: Record<string, string | undefined>): void {
	if ((env.CACHE_DRIVER?.trim() || 'array') === 'array') {
		console.warn(
			'[production] CACHE_DRIVER is array: each replica keeps its own cache, so invalidation on one leaves the others stale. Use CACHE_DRIVER=redis with more than one replica.',
		);
	}

	const queue = env.QUEUE_DRIVER?.trim() || 'sync';

	if (queue === 'sync') {
		console.warn(
			`[production] QUEUE_DRIVER is ${queue}: jobs run in the process that dispatches them and are lost when it stops. Use QUEUE_DRIVER=redis for background work.`,
		);
	}

	// Reached only when MAIL_ALLOW_LOG_IN_PRODUCTION let the log driver through.
	if (env.MAIL_DRIVER?.trim() === 'log') {
		console.warn(
			'[production] MAIL_DRIVER is log: mail is written to stdout and never delivered. Use MAIL_DRIVER=smtp to send it.',
		);
	}

	if ((env.STORAGE_DRIVER?.trim() || 'local') === 'local') {
		console.warn(
			'[production] STORAGE_DRIVER is local: uploads need persistent storage to survive container replacement. Each replica has its own files unless they share a volume. Set STORAGE_DRIVER=s3 for shared object storage.',
		);
	}
}

function assertPublishedTestTokensRotated(env: Record<string, string | undefined>): void {
	const adminToken = env.ADMIN_API_TOKEN ?? '';

	const memberToken = env.MEMBER_API_TOKEN ?? '';

	const scimToken = env.SCIM_BEARER_TOKEN ?? '';

	if (PUBLISHED_TEST_TOKENS.has(adminToken) || PUBLISHED_TEST_TOKENS.has(memberToken)) {
		throw new Error(
			'Production startup blocked: rotate ADMIN_API_TOKEN and MEMBER_API_TOKEN away from published test defaults.',
		);
	}

	if (scimToken && PUBLISHED_TEST_SCIM_TOKENS.has(scimToken)) {
		throw new Error(
			'Production startup blocked: rotate SCIM_BEARER_TOKEN away from published test defaults.',
		);
	}
}

function assertTokenAuthProductionSecrets(env: Record<string, string | undefined>): void {
	assertPublishedTestTokensRotated(env);

	// Required so that rotating tokens is a decision.
	if (!env.API_TOKEN_DEFAULT_EXPIRY_DAYS?.trim()) {
		throw missingSettings('API_TOKEN_DEFAULT_EXPIRY_DAYS');
	}
}

/** Selected by the application, or, when its flags are unknown, configured in the environment. */
function checked(
	env: Record<string, string | undefined>,
	enabled: boolean | undefined,
	settings: readonly string[],
): boolean {
	return enabled ?? settings.some((name) => Boolean(env[name]?.trim()));
}

function assertScimProductionSecrets(
	env: Record<string, string | undefined>,
	enabled: boolean | undefined,
	required: boolean,
): void {
	if (checked(env, enabled, ['SCIM_BEARER_TOKEN', 'SCIM_TENANT_TOKENS'])) {
		const scimToken = env.SCIM_BEARER_TOKEN?.trim();

		const tokens = parseScimTenantTokens(env.SCIM_TENANT_TOKENS);

		// Refuses a workspace given two tokens.
		createScimTokenResolver(env);

		if (!scimToken && tokens.size === 0) {
			if (required) {
				throw new Error(
					'Production startup blocked: set SCIM_BEARER_TOKEN or SCIM_TENANT_TOKENS while SCIM is on.',
				);
			}

			return;
		}

		if (
			(scimToken && PUBLISHED_TEST_SCIM_TOKENS.has(scimToken)) ||
			[...tokens.values()].some((value) => PUBLISHED_TEST_SCIM_TOKENS.has(value))
		) {
			throw new Error(
				'Production startup blocked: rotate SCIM_BEARER_TOKEN away from published test defaults.',
			);
		}

		if (scimToken && scimToken.length < MIN_SECRET_LENGTH) {
			throw new Error(
				`Production startup blocked: SCIM_BEARER_TOKEN must be at least ${MIN_SECRET_LENGTH} characters. Generate one with \`openssl rand -base64 48\`.`,
			);
		}

		// Each mapped token authenticates a tenant's provisioning on its own: same minimum.
		for (const [tenantId, token] of tokens) {
			if (token.length < MIN_SECRET_LENGTH) {
				throw new Error(
					`Production startup blocked: the SCIM_TENANT_TOKENS token for tenant ${tenantId} must be at least ${MIN_SECRET_LENGTH} characters. Generate one with \`openssl rand -base64 48\`.`,
				);
			}
		}
	}
}

function assertSamlProductionSecrets(
	env: Record<string, string | undefined>,
	enabled: boolean | undefined,
	required: boolean,
): void {
	if (checked(env, enabled, SAML_CONNECTION)) {
		// Beside a workspace map, the flat connection to workspace 1 is optional.
		assertSamlConnectionSecrets(env, required && !env.ENTERPRISE_SSO_WORKSPACES?.trim());
	}
}

function assertMappedEnterpriseSecrets(
	env: Record<string, string | undefined>,
	accounts: PreflightChecks['accounts'],
): void {
	const mapped = env.ENTERPRISE_SSO_WORKSPACES?.trim();

	if (mapped) {
		createEnterpriseConfig(
			env,
			{
				// Unknown flags: a connection a workspace carries is checked as one.
				oidc: accounts ? accounts.oidc === true : /"oidc"\s*:/.test(mapped),
				saml: accounts ? accounts.saml === true : /"saml"\s*:/.test(mapped),
			},
			'',
			{ secret: '', production: true },
			true,
			true,
		);
	}
}

const SAML_CONNECTION = [
	'SAML_IDP_CERT',
	'SAML_IDP_SSO_URL',
	'SAML_SP_ENTITY_ID',
	'SAML_ACS_URL',
	'SAML_IDP_ISSUER',
] as const;

function assertSamlConnectionSecrets(
	env: Readonly<Record<string, string | undefined>>,
	required: boolean,
): void {
	const missing = required ? SAML_CONNECTION.filter((name) => !env[name]?.trim()) : [];

	if (missing.length > 0) {
		throw new Error(
			`Production startup blocked: set ${missing.join(', ')} while SAML sign-in is on.`,
		);
	}

	if (env.SAML_WANT_RESPONSE_SIGNED === 'false' && env.SAML_WANT_ASSERTION_SIGNED === 'false') {
		throw new Error(
			'Production startup blocked: require a SAML response signature, an assertion signature, or both.',
		);
	}
}

type Check = (env: Record<string, string | undefined>) => void;

function assertOAuthStateSecret(
	env: Record<string, string | undefined>,
	accounts: PreflightChecks['accounts'],
): void {
	const selected = accounts?.github || accounts?.oidc || accounts?.saml;

	if ((selected || isOAuthEnabled(env)) && !env.OAUTH_STATE_SECRET?.trim()) {
		throw new Error(
			'Production startup blocked: set OAUTH_STATE_SECRET for OAuth CSRF protection.',
		);
	}
}

function assertStripeWebhookSecret(env: Record<string, string | undefined>): void {
	if (!env.STRIPE_WEBHOOK_SECRET?.trim()) {
		throw missingSettings('STRIPE_WEBHOOK_SECRET');
	}
}

/** Feature switches that production refuses, or that need their own key. */
const FEATURE_CHECKS: readonly Check[] = [
	(env) => {
		if (envFlagEnabled(env.UPLOAD_ALLOW_UNKNOWN_MIME)) {
			throw new Error(
				'Production startup blocked: set UPLOAD_ALLOW_UNKNOWN_MIME=false (unknown MIME types are not allowed).',
			);
		}
	},
	(env) => {
		if (isCorsConfigured(env)) {
			const corsOrigins = (env.CORS_ALLOWED_ORIGINS ?? '*')
				.split(',')
				.map((origin) => origin.trim());

			if (corsOrigins.includes('*')) {
				throw new Error(
					'Production startup blocked: set explicit CORS_ALLOWED_ORIGINS instead of wildcard.',
				);
			}
		}
	},
	(env) => {
		if (envFlagEnabled(env.TENANT_DEV_HEADERS)) {
			throw new Error('Production startup blocked: set TENANT_DEV_HEADERS=false.');
		}
	},
];

function warnSiemExport(env: Record<string, string | undefined>): void {
	if (!env.SIEM_EXPORT_URL?.trim() && envFlagEnabled(env.FEATURE_SIEM_EXPORT)) {
		console.warn('[secrets] SIEM_EXPORT_URL is not configured; audit logs remain database-only.');
	}
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

type LivePostgresRoleInspector = () => Promise<LivePostgresRole | null>;

/**
 * Generated request traffic uses APP_DATABASE_URL when set, otherwise DATABASE_URL.
 * Fixture DATABASE_URL may stay a superuser for migrate:fresh DROP. That URL is
 * not the rls runtime pool. MIGRATION_DATABASE_URL may stay a superuser.
 */
function rlsRuntimeDatabaseUrl(
	env: Record<string, string | undefined>,
): { name: 'APP_DATABASE_URL' | 'DATABASE_URL'; raw: string } | null {
	const app = env.APP_DATABASE_URL?.trim();

	if (app) {
		return { name: 'APP_DATABASE_URL', raw: app };
	}

	const database = env.DATABASE_URL?.trim();

	if (database) {
		return { name: 'DATABASE_URL', raw: database };
	}

	return null;
}

/**
 * FORCE RLS does not apply to PostgreSQL superusers or BYPASSRLS roles.
 * Username postgres/root is a fast path. Empty username on a postgres URL
 * must not skip. Named superusers (deploy, app) are caught by the live
 * pg_roles check in assertRlsLiveDatabaseRole().
 */
function assertRlsUsesAppDatabaseRole(env: Record<string, string | undefined>): void {
	if (!isRlsTenancy(env)) {
		return;
	}

	const runtime = rlsRuntimeDatabaseUrl(env);

	if (!runtime) {
		return;
	}

	const user = postgresUrlUsername(runtime.raw);

	if (user === null) {
		return;
	}

	if (user === '') {
		throw new Error(
			`TENANCY_DRIVER=rls startup blocked: ${runtime.name} must include a NOBYPASSRLS role username.`,
		);
	}

	if (RLS_BYPASS_DATABASE_USERS.has(user.toLowerCase())) {
		throw new Error(
			`TENANCY_DRIVER=rls startup blocked: ${runtime.name} for TENANCY_DRIVER=rls must use a NOBYPASSRLS role, not ${user}. FORCE RLS does not apply to PostgreSQL superusers.`,
		);
	}
}

/** Custom resolvers must meet the same deterministic rules as an environment-selected URL. */
function assertResolvedDatabaseSecrets(
	env: Readonly<Record<string, string | undefined>>,
	url: string,
): void {
	if (isProductionEnv(env)) {
		assertNoPlaceholderSecrets({
			APP_DATABASE_URL: url,
			OPERATIONS_DATABASE_URL: env.OPERATIONS_DATABASE_URL,
		});
	}

	assertRlsUsesAppDatabaseRole({ ...env, APP_DATABASE_URL: url });
}

/**
 * After the runtime pool opens, reject direct or indirect RLS bypass privileges for
 * TENANCY_DRIVER=rls, including local. Fail closed if the live query cannot run.
 * MIGRATION_DATABASE_URL may stay a superuser.
 */
async function assertRlsLiveDatabaseRole(
	env: Record<string, string | undefined>,
	inspect: LivePostgresRoleInspector,
): Promise<void> {
	if (!isRlsTenancy(env)) {
		return;
	}

	const runtime = rlsRuntimeDatabaseUrl(env);

	if (!runtime || !isPostgresUrl(runtime.raw)) {
		return;
	}

	const source = runtime.name;

	assertRlsUsesAppDatabaseRole(env);
	const expected = postgresUrlUsername(runtime.raw);

	let role: LivePostgresRole | null;

	try {
		const inspected = await inspect();

		// Snapshot the inspected properties before validating the identity.
		role = inspected && {
			rolname: inspected.rolname,
			rolsuper: inspected.rolsuper,
			rolbypassrls: inspected.rolbypassrls,
			owns_rls_tables: inspected.owns_rls_tables,
			has_privileged_membership: inspected.has_privileged_membership,
			can_create_temp: inspected.can_create_temp,
		};
	} catch {
		throw new Error(
			`TENANCY_DRIVER=rls startup blocked: could not inspect the live Postgres role for ${source} ` +
				`(configured login ${JSON.stringify(expected)}).`,
		);
	}
	assertPostgresRoleCannotBypassRls(role, source);

	if (role.rolname !== expected) {
		throw new Error(
			`TENANCY_DRIVER=rls startup blocked: the live Postgres role for ${source} ` +
				'does not match its configured login: ' +
				`expected ${JSON.stringify(expected)}, received ${JSON.stringify(role.rolname)}.`,
		);
	}

	for (const warning of postgresRoleWarnings(role, source)) {
		console.warn(`[database] ${warning}`);
	}
}

/** Signed links (password reset, email verification) and redirects are built from APP_URL. */
function assertPublicAppUrl(env: Record<string, string | undefined>): void {
	const raw = env.APP_URL?.trim() ?? '';

	let url: URL | null = null;

	try {
		url = raw ? new URL(raw) : null;
	} catch {
		url = null;
	}

	if (!raw) {
		throw missingSettings('APP_URL');
	}

	if (
		!url ||
		!/^https?:$/.test(url.protocol) ||
		LOCAL_HOSTS.has(url.hostname) ||
		url.username ||
		url.password
	) {
		// A value with a user name or password is described, never printed.
		const shown = raw.includes('@') ? 'an address with a user name or password' : `"${raw}"`;

		throw new Error(
			`Production startup blocked: APP_URL is ${shown}; set APP_URL to the public origin of this app (for example https://app.example.com). localhost and IP loopback addresses are refused; http://app.localhost:PORT works for a trial of the production build. Signed links and redirects are built from it.`,
		);
	}

	if (url.protocol === 'http:') {
		console.warn('[secrets] APP_URL uses HTTP. Secure session cookies require HTTPS.');
	}
}

/** Every runtime boot opens the application database: production has no default for it. */
function assertDatabaseUrl(env: Record<string, string | undefined>): void {
	if (!env.APP_DATABASE_URL?.trim() && !env.DATABASE_URL?.trim()) {
		throw missingSettings('DATABASE_URL');
	}
}

/** Cookie-enabled applications need a CSRF signing key. Browser apps use SESSION_SECRET. */
function assertCsrfKey(env: Record<string, string | undefined>): void {
	// Browser apps are told to set SESSION_SECRET by their own check.
	if (isViewsMode(parseFrontendMode(env.FRONTEND_MODE))) {
		return;
	}

	if (!env.CSRF_SECRET?.trim() && !env.SESSION_SECRET?.trim()) {
		throw missingSettings('CSRF_SECRET');
	}
}

/** Run every check; each one that fails adds its error instead of hiding the rest. */
function collectFailures(
	env: Record<string, string | undefined>,
	checks: readonly Check[],
): unknown[] {
	const failures: unknown[] = [];

	for (const check of checks) {
		try {
			check(env);
		} catch (error) {
			failures.push(error);
		}
	}

	return failures;
}

const PRODUCTION_PREFIX = 'Production startup blocked: ';

function failureMessage(failure: unknown): string {
	const message = Error.isError(failure) ? failure.message : String(failure);

	return message.startsWith(PRODUCTION_PREFIX) ? message.slice(PRODUCTION_PREFIX.length) : message;
}

/** One error for every problem, so one restart fixes them all. A single problem is thrown as is. */
function startupBlocked(found: readonly unknown[]): unknown {
	const missing = [...new Set(found.flatMap(namedSettings))];

	const failures = [
		...(missing.length > 0 ? [missingSettings(...missing)] : []),
		...found.filter((failure) => namedSettings(failure).length === 0),
	];

	if (failures.length === 1) {
		return failures[0];
	}

	return new Error(
		`Production startup blocked by ${failures.length} problems; fix them all before restarting:\n${failures.map((failure) => `  - ${failureMessage(failure)}`).join('\n')}`,
	);
}

type PreflightChecks = Readonly<{
	/** Resolved secret fields from the application schema, including its defaults. */
	declaredSecrets?: Readonly<Record<string, string>>;
	csrf?: boolean;
	signedUrls?: boolean;
	customMail?: boolean;
	customStorage?: boolean;
	/** `false` for an application without accounts, which hashes no token. */
	auth?: boolean;
	requireOperations?: boolean;
	/** What the auth configuration turns on; without it only the environment is checked. */
	accounts?: AccountCapabilityFlags;
	/** The integrations `defineApplication` switches on. */
	billing?: boolean;
	webhooks?: boolean;
	/**
	 * `deferred` for a boot that serves no HTTP: a provider's settings may be absent, and only
	 * what is present is checked.
	 */
	providerSettings?: 'required' | 'deferred';
}>;

/** Required inputs of independent features are checked together even if no database URL exists. */
function assertSelectedSettings(
	env: Record<string, string | undefined>,
	controls: PreflightChecks,
): void {
	const required = [
		{
			name: 'OPERATIONS_DATABASE_URL',
			required: controls.requireOperations === true && isRlsTenancy(env),
		},
		{
			name: 'REDIS_URL',
			required: env.QUEUE_DRIVER === 'redis' || env.CACHE_DRIVER === 'redis',
		},
		{
			name: 'MAIL_HOST',
			required: env.MAIL_DRIVER === 'smtp' && !controls.customMail,
		},
		{
			name: 'MAIL_FROM',
			required: env.MAIL_DRIVER === 'smtp' && !controls.customMail,
		},
		{
			name: 'SIGNED_URL_SECRET',
			required:
				controls.signedUrls === true &&
				!env.SESSION_SECRET?.trim() &&
				!env.OAUTH_STATE_SECRET?.trim(),
		},
	];

	const missing = required.filter(({ name, required }) => required && !env[name]?.trim());

	if (missing.length > 0) {
		throw missingSettings(...missing.map(({ name }) => name));
	}
}

function assertProductionSecrets(
	env: Record<string, string | undefined> = process.env,
	controls: PreflightChecks = {},
): void {
	const production = isProductionEnv(env);

	const providersRequired = controls.providerSettings !== 'deferred';

	let encryption: ReturnType<typeof resolveFieldEncryptionKeyring> | undefined;

	// Explicit keyring configuration is validated at boot, also in development.
	const keyringInvalid = collectFailures(env, [
		(checked) => {
			encryption = resolveFieldEncryptionKeyring(checked);
		},
	]);

	const keyringChecks: Check[] =
		keyringInvalid.length > 0
			? []
			: [
					() => {
						if (
							(controls.accounts?.encryptEmail || controls.webhooks || controls.accounts?.mfa) &&
							!encryption
						) {
							throw new Error(
								'Set KMS_ENCRYPTION_KEYRING when encryptEmail, outbound webhooks, or MFA is enabled.',
							);
						}
					},
					...(production ? [assertEncryptionKeys] : []),
				];

	const failures = [
		...keyringInvalid,
		...collectFailures(env, [
			...keyringChecks,
			...(production
				? [
						assertDatabaseUrl,
						(checked: Record<string, string | undefined>) =>
							assertSelectedSettings(checked, controls),
						(checked: Record<string, string | undefined>) =>
							assertNoPlaceholderSecrets(checked, controls.declaredSecrets),
						assertRedisUrl,
						assertSecretLengths,
						...(controls.auth === false ? [] : [assertTokenPepper]),
						...(controls.csrf === false ? [] : [assertCsrfKey]),
						(checked: Record<string, string | undefined>) => {
							const drivers = [
								'QUEUE_DRIVER',
								'CACHE_DRIVER',
								// A factory in the definition replaces the driver.
								...(controls.customMail ? [] : ['MAIL_DRIVER']),
								...(controls.customStorage ? [] : ['STORAGE_DRIVER']),
							].filter((name) => !checked[name]?.trim());

							if (drivers.length > 0) {
								throw missingSettings(...drivers);
							}
						},
						...(controls.customMail ? [] : [assertMailDelivers]),
						assertAuthDevHeadersDisabled,
						assertPublicAppUrl,
						(checked: Record<string, string | undefined>) => {
							if (controls.accounts?.token || isTokenAuthEnabled(checked)) {
								assertTokenAuthProductionSecrets(checked);
							}
						},
						(checked: Record<string, string | undefined>) =>
							assertScimProductionSecrets(checked, controls.accounts?.scim, providersRequired),
						(checked: Record<string, string | undefined>) =>
							assertSamlProductionSecrets(checked, controls.accounts?.saml, providersRequired),
						...(providersRequired
							? [
									(checked: Record<string, string | undefined>) =>
										assertOAuthStateSecret(checked, controls.accounts),
								]
							: []),
						(checked: Record<string, string | undefined>) =>
							assertMappedEnterpriseSecrets(checked, controls.accounts),
						...(controls.billing && providersRequired ? [assertStripeWebhookSecret] : []),
						...FEATURE_CHECKS,
						(checked: Record<string, string | undefined>) => {
							if (isViewsMode(parseFrontendMode(checked.FRONTEND_MODE))) {
								assertSessionSecret(checked);
							}
						},
						assertRlsUsesAppDatabaseRole,
					]
				: []),
		]),
	];

	if (failures.length > 0) {
		throw startupBlocked(failures);
	}

	if (production) {
		warnSiemExport(env);
		warnSingleProcessDrivers(env);
	}
}

export { assertProductionSecrets, assertResolvedDatabaseSecrets, assertRlsLiveDatabaseRole };
