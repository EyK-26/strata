import { expect, test } from 'bun:test';

import { type AuthRuntimeFeatures, createAuthRuntimeConfig } from '#bootstrap/auth/runtimeConfig';
import { intendedUrlTtlSeconds } from '#core/auth/intendedUrlCookie';
import {
	createPasswordConfirmCookie,
	passwordConfirmTtlSeconds,
} from '#core/auth/passwordConfirmCookie';
import { sessionTtlSeconds } from '#core/auth/sessionCookie';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { resolveMaxUploadBytes } from '#core/http/uploads';
import { createOAuthState } from '#core/security/oauthState';
import { resolveDefaultTokenExpiryDays } from '#core/security/tokenExpiry';

const features = { cookie: false, token: true };

test('public registration requires explicit opt-in', () => {
	const config = (registration?: boolean) =>
		createAuthRuntimeConfig(
			{
				environment: {
					TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
					SIGNED_URL_SECRET: 'fixture-owned-signing-key',
				},
				production: false,
			},
			{ ...features, registration },
		);

	expect(config().registrationEnabled).toBe(false);
	expect(config(true).registrationEnabled).toBe(true);
});

test('auth runtime snapshots feature policy and resolves documented blank defaults', () => {
	const environment = {
		TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
		SIGNED_URL_SECRET: 'fixture-owned-signing-key',
		API_TOKEN_DEFAULT_EXPIRY_DAYS: ' ',
	};

	const config = createAuthRuntimeConfig({ environment, production: false }, features);

	environment.TOKEN_HASH_PEPPER = 'changed-after-boot';
	expect(config.tokenPepper).toBe('fixture-owned-pepper');
	expect(config.registrationEnabled).toBe(false);
	expect(config.tokenExpiryDays).toBe(30);
	expect(Object.isFrozen(config)).toBe(true);
});
test('a session length the cookie and the database cannot hold is refused at start', () => {
	expect(sessionTtlSeconds({ SESSION_TTL_SECONDS: '2147483647' })).toBe(2147483647);
	expect(() => sessionTtlSeconds({ SESSION_TTL_SECONDS: '2147483648' })).toThrow(
		'SESSION_TTL_SECONDS',
	);
});

test.each(['12junk', '1.5', '1e3', '9007199254740992', '0'])(
	'integer environment consumers reject invalid explicit values: %s',
	(raw) => {
		const consumers = [
			() => intendedUrlTtlSeconds({ INTENDED_URL_TTL_SECONDS: raw }),
			() => passwordConfirmTtlSeconds({ PASSWORD_CONFIRM_TIMEOUT: raw }),
			() => sessionTtlSeconds({ SESSION_TTL_SECONDS: raw }),
			() => resolveMaxUploadBytes(raw),
			() => resolveDefaultTokenExpiryDays(raw),
		];

		for (const consume of consumers) {
			expect(consume).toThrow();
		}
	},
);

test('auth configuration exposes the token expiry only with the token transport', () => {
	for (const token of [true, false]) {
		const config = createAuthRuntimeConfig(
			{
				environment: {
					TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
					SIGNED_URL_SECRET: 'fixture-owned-signing-key',
					API_TOKEN_DEFAULT_EXPIRY_DAYS: '7',
				},
				production: false,
			},
			{ ...features, token },
		);

		// This assignment guards the published inferred return type as well as runtime values.
		const numeric: { tokenExpiryDays: number | null } = config;

		expect(numeric.tokenExpiryDays).toBe(token ? 7 : null);
	}
});

test('disabled transports still validate their expiry variables, as boot does', () => {
	expect(() =>
		createAuthRuntimeConfig(
			{ environment: { API_TOKEN_DEFAULT_EXPIRY_DAYS: 'invalid' }, production: false },
			{ ...features, token: false },
		),
	).toThrow('Invalid environment');
});

test('cookie authentication requires an explicit composition secret', () => {
	expect(() =>
		createAuthRuntimeConfig({ environment: {}, production: false }, { ...features, cookie: true }),
	).toThrow('SESSION_SECRET');
});

test('password confirmation snapshots its protected destination and browser session cookie', () => {
	const config = createAuthRuntimeConfig(
		{
			environment: {
				TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
				SESSION_COOKIE_NAME: 'app_session',
			},
			production: true,
			sessionSecret: 's'.repeat(40),
		},
		{ ...features, cookie: true, passwordConfirmFallbackPath: '/account/mfa' },
	);

	expect(config.passwordConfirmation.fallbackPath).toBe('/account/mfa');
	expect(config.sessionCookie).toMatchObject({ cookieName: 'app_session', production: true });
	expect(config.passwordConfirmation.sessionCookie).toEqual(config.sessionCookie);
});

test('provider credentials are ignored until the provider is registered', () => {
	const config = createAuthRuntimeConfig(
		{
			environment: {
				OIDC_CLIENT_SECRET: 'unused',
				GITHUB_CLIENT_SECRET: 'unused',
				SCIM_WORKSPACE_TOKENS: 'invalid',
				TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
			},
			production: false,
			sessionSecret: 'session-secret-for-runtime-tests',
		},
		{ ...features, cookie: true },
	);

	expect(config.saml).toBeUndefined();
	expect(config.scimWorkspaceForToken('unused')).toBeNull();
	expect(config.oauthEnabled).toBe(false);
	expect(config.oidc.clientSecret).toBe('');
	expect(config.github.clientSecret).toBe('');
});

test('cookie runtime captures signed URL, OAuth, password confirmation, SAML and workspace options', () => {
	const environment = {
		APP_URL: 'https://app.example.test/',
		TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
		APP_KEY_PREFIX: 'acme',
		APP_NAME: 'Acme',
		OIDC_ALLOW_PRIVATE: 'true',
		SAML_IDP_SSO_URL: 'https://idp.example.test/login',
		SAML_IDP_CERT: 'certificate',
		SAML_SP_ENTITY_ID: 'acme',
		SAML_ACS_URL: 'https://app.example.test/saml/acs',
		SAML_IDP_ISSUER: 'idp',
		SCIM_WORKSPACE_TOKENS: '7:workspace-secret',
		PASSWORD_CONFIRM_TIMEOUT: '90',
		GITHUB_CLIENT_ID: 'github-id',
		GITHUB_CLIENT_SECRET: 'github-secret',
		GITHUB_REDIRECT_URI: 'https://app.example.test/github',
		OIDC_ISSUER: 'https://idp.example.test',
		OIDC_CLIENT_ID: 'oidc-id',
		OIDC_CLIENT_SECRET: 'oidc-secret',
		OIDC_REDIRECT_URI: 'https://app.example.test/oidc',
	};

	const config = createAuthRuntimeConfig(
		{
			environment,
			production: true,
			sessionSecret: 'session-secret-for-runtime-tests',
		},
		{
			...features,
			cookie: true,
			saml: true,
			oidc: true,
			github: true,
			scim: true,
			workspaces: true,
		},
	);

	environment.SCIM_WORKSPACE_TOKENS = '9:replacement';
	expect(config.appUrl).toBe('https://app.example.test');
	expect(config.sessionCookie).toEqual({
		cookieName: 'acme_session',
		maxAgeSeconds: 14 * 24 * 60 * 60,
		production: true,
	});
	expect(config.signatureSecret).toBe('session-secret-for-runtime-tests');
	expect(config.oauth.secret).toBe(config.signatureSecret);
	expect(config.passwordConfirmation.ttlSeconds).toBe(90);
	expect(config.passwordConfirmation.cookieName).toBe('__Host-acme_password_confirmed');
	expect(config.saml?.spEntityId).toBe('acme');
	expect(config.scimWorkspaceForToken('workspace-secret')).toBe(7);
	expect(config.scimWorkspaceForToken('replacement')).toBeNull();
	expect(config.oidc.networkPolicy).toEqual({ production: true, allowPrivate: true });
});

test('without workspaces a directory token is for workspace 1', () => {
	const workspaceFor = (SCIM_WORKSPACE_TOKENS: string) =>
		createAuthRuntimeConfig(
			{
				environment: {
					SCIM_WORKSPACE_TOKENS,
					TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
					SIGNED_URL_SECRET: 'fixture-owned-signing-key',
				},
				production: false,
			},
			{ ...features, scim: true },
		).scimWorkspaceForToken('directory');

	expect(workspaceFor('1:directory')).toBe(1);
	expect(() => workspaceFor('1:directory,7:other')).toThrow(
		'SCIM_WORKSPACE_TOKENS names workspace 7, but without workspaces only workspace 1 exists.',
	);
});

test('explicit runtime security options are captured without sharing mutable confirmation settings', () => {
	const passwordConfirmation = {
		secret: 'confirmation-secret',
		cookieName: 'confirmed',
		ttlSeconds: 120,
		production: false,
	};

	const config = createAuthRuntimeConfig(
		{
			environment: { TOKEN_HASH_PEPPER: 'fixture-owned-pepper' },
			production: false,
			signatureSecret: 'signature-secret',
			oauthStateSecret: 'oauth-secret',
			passwordConfirmation,
		},
		features,
	);

	passwordConfirmation.ttlSeconds = 999;
	expect(config.signatureSecret).toBe('signature-secret');
	expect(config.oauth.secret).toBe('oauth-secret');
	expect(config.passwordConfirmation.ttlSeconds).toBe(120);
	expect(Object.isFrozen(config.passwordConfirmation)).toBe(true);
});

test('an unconfigured production key stays blank', () => {
	const tokenOnly = { cookie: false, token: true };

	const unconfigured = createAuthRuntimeConfig(
		{
			environment: { APP_ENV: 'production', TOKEN_HASH_PEPPER: 'fixture-owned-pepper' },
			production: true,
			signatureSecret: '',
		},
		tokenOnly,
	);

	// Each signer refuses a blank key, so a route that needs one fails instead of signing.
	expect(unconfigured.passwordConfirmation.secret).toBe('');
	expect(unconfigured.oauth.secret).toBe('');
	expect(unconfigured.signatureSecret).toBe('');
	expect(() => createPasswordConfirmCookie(1, 0, unconfigured.passwordConfirmation)).toThrow(
		'Explicit password confirmation secret is required.',
	);
	expect(() => createOAuthState(unconfigured.oauth)).toThrow(
		'Explicit OAuth state secret is required.',
	);

	const sessionSecret = 's'.repeat(40);

	const configured = createAuthRuntimeConfig(
		{
			environment: {
				APP_ENV: 'production',
				SESSION_SECRET: sessionSecret,
				TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
			},
			production: true,
		},
		tokenOnly,
	);

	expect(configured.passwordConfirmation.secret).toBe(sessionSecret);
	expect(configured.oauth.secret).toBe(sessionSecret);
	expect(configured.signatureSecret).toBe(sessionSecret);

	const development = createAuthRuntimeConfig(
		{ environment: { APP_ENV: 'local' }, production: false },
		tokenOnly,
	);

	for (const secret of [
		development.passwordConfirmation.secret,
		development.oauth.secret,
		development.signatureSecret,
	]) {
		expect(secret.length).toBeGreaterThanOrEqual(32);
	}
});

const enterpriseEnvironment = {
	TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
	OIDC_ISSUER: 'https://idp.example.test',
	OIDC_CLIENT_ID: 'oidc-id',
	OIDC_CLIENT_SECRET: 'oidc-secret',
	OIDC_REDIRECT_URI: 'https://oidc.example.test:8443/callback',
	SAML_IDP_SSO_URL: 'https://idp.example.test/login',
	SAML_IDP_CERT: 'certificate',
	SAML_SP_ENTITY_ID: 'saml-application',
	SAML_IDP_ISSUER: 'idp',
	SAML_ACS_URL: 'https://saml.example.test/acs',
};

function enterpriseRuntime(
	environment: Record<string, string> = enterpriseEnvironment,
	workspaces = true,
	selected: { readonly oidc?: boolean; readonly saml?: boolean } = {},
) {
	return createAuthRuntimeConfig(
		{
			environment,
			production: true,
			sessionSecret: 'session-secret-for-runtime-tests',
		},
		{ ...features, cookie: true, oidc: true, saml: true, workspaces, ...selected },
	);
}

test.each([
	['OIDC_ID_TOKEN_ALGORITHM', 'HS256', 'OIDC_ID_TOKEN_ALGORITHM must be RS256, PS256, or ES256.'],
	[
		'OIDC_TOKEN_AUTH_METHOD',
		'none',
		'OIDC_TOKEN_AUTH_METHOD must be client_secret_post or client_secret_basic.',
	],
	['OIDC_REDIRECT_URI', 'http://localhost:3000/callback', 'Enterprise callbacks require HTTPS'],
	['SAML_ACS_URL', 'https://saml.example.test/acs?test=1', 'Enterprise callbacks require HTTPS'],
])('enterprise configuration rejects unsupported %s=%s at startup', (field, value, message) => {
	expect(() => enterpriseRuntime({ ...enterpriseEnvironment, [field]: value })).toThrow(message);
});

test('required SSO does not depend on the boot mode', () => {
	const runtime = (environment: Record<string, string>, deferProviderSettings: boolean) =>
		createAuthRuntimeConfig(
			{
				environment,
				production: true,
				sessionSecret: 'session-secret-for-runtime-tests',
				deferProviderSettings,
			},
			{ ...features, cookie: true, oidc: true, saml: true, workspaces: true },
		);

	const configured = { ...enterpriseEnvironment, ENTERPRISE_SSO_REQUIRED: 'true' };

	for (const deferred of [false, true]) {
		expect(runtime(configured, deferred).enterpriseSsoRequired(1)).toBe(true);
	}

	const bare = { TOKEN_HASH_PEPPER: 'fixture-owned-pepper', ENTERPRISE_SSO_REQUIRED: 'true' };

	expect(runtime(bare, true).enterpriseSsoRequired(1)).toBe(true);
});

test('the flat settings are workspace 1, which an app without workspaces has', () => {
	const config = enterpriseRuntime(
		{ ...enterpriseEnvironment, ENTERPRISE_SSO_REQUIRED: 'true' },
		false,
	);

	expect(config.enterpriseSsoRequired(1)).toBe(true);
});

test('enterprise runtime binds login to the configured callback host and workspace', async () => {
	const environment = {
		...enterpriseEnvironment,
		OIDC_ID_TOKEN_ALGORITHM: ' ES256 ',
		OIDC_TOKEN_AUTH_METHOD: ' client_secret_basic ',
	};

	const config = enterpriseRuntime(environment);

	environment.OIDC_REDIRECT_URI = 'https://replacement.example.test/callback';

	const oidc = new Request('https://oidc.example.test:8443/callback');

	const saml = new Request('https://saml.example.test/acs');

	expect(config.oidc.idTokenAlgorithm).toBe('ES256');
	expect(config.oidc.tokenAuthMethod).toBe('client_secret_basic');
	expect(config.enterpriseLoginAllowed(oidc, 1, 'oidc')).toBe(true);
	expect(config.enterpriseLoginAllowed(saml, 1, 'saml')).toBe(true);
	expect(config.enterpriseLoginAllowed(saml, 1, 'oidc')).toBe(false);
	expect(config.enterpriseLoginAllowed(oidc, 2, 'oidc')).toBe(false);
	expect(
		config.enterpriseLoginAllowed(new Request('https://oidc.example.test/callback'), 1, 'oidc'),
	).toBe(false);
	expect(config.enterpriseLoginAllowed(new Request(environment.OIDC_REDIRECT_URI), 1, 'oidc')).toBe(
		false,
	);

	const forwarded = new Request('https://internal.example.test', {
		headers: { host: 'internal.example.test', 'x-forwarded-host': 'OIDC.example.test:8443' },
	});

	const direct = new Request('https://internal.example.test', {
		headers: { host: 'SAML.example.test', 'x-forwarded-host': 'untrusted.example.test' },
	});

	const directWithoutForwarding = new Request(direct.url, {
		headers: { host: 'saml.example.test' },
	});

	const requestMeta = { ipAddress: null, userAgent: null, forwardedHostTrusted: true };

	expect(config.enterpriseLoginAllowed(forwarded, 1, 'oidc')).toBe(false);
	expect(config.enterpriseLoginAllowed(direct, 1, 'saml')).toBe(true);
	await runWithRequestMeta(requestMeta, async () => {
		expect(config.enterpriseLoginAllowed(forwarded, 1, 'oidc')).toBe(true);
		expect(config.enterpriseLoginAllowed(direct, 1, 'saml')).toBe(false);
		expect(config.enterpriseLoginAllowed(directWithoutForwarding, 1, 'saml')).toBe(true);
	});

	const disabled = enterpriseRuntime(enterpriseEnvironment, true, { oidc: false, saml: false });

	expect(disabled.enterpriseLoginAllowed(oidc, 1, 'oidc')).toBe(false);
	expect(disabled.enterpriseLoginAllowed(saml, 1, 'saml')).toBe(false);
});

const workspaceOidc = {
	OIDC_ISSUER: 'https://directory.example.test/team',
	OIDC_CLIENT_ID: 'team-one',
	OIDC_CLIENT_SECRET: 'directory-application-secret',
	OIDC_REDIRECT_URI: 'https://one.example.test/auth/oidc/callback',
};

const workspaceSaml = {
	SAML_IDP_SSO_URL: 'https://idp.example.test/login',
	SAML_IDP_CERT: 'certificate',
	SAML_SP_ENTITY_ID: 'finance',
	SAML_IDP_ISSUER: 'idp',
	SAML_ACS_URL: 'https://two.example.test/auth/saml/acs',
};

const workspaceEnvironment = (settings: unknown, environment: Record<string, string> = {}) => ({
	TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
	ENTERPRISE_SSO_WORKSPACES: JSON.stringify(settings),
	...environment,
});

test('workspace registry selects independent providers by workspace and trusted callback authority', () => {
	const config = enterpriseRuntime(
		workspaceEnvironment(
			{
				7: { oidc: workspaceOidc, required: true, sessionMaxAgeSeconds: 1800 },
				9: {
					saml: workspaceSaml,
					oidc: {
						...workspaceOidc,
						OIDC_CLIENT_ID: 'team-two',
						OIDC_REDIRECT_URI: 'https://two.example.test/auth/oidc/callback',
					},
				},
			},
			{},
		),
	);

	const one = new Request('https://one.example.test/login');

	const two = new Request('https://two.example.test/login');

	const oneOidc = config.enterpriseConnection(one, 7, 'oidc');

	const twoOidc = config.enterpriseConnection(two, 9, 'oidc');

	const twoSaml = config.enterpriseConnection(two, 9, 'saml');

	if (!oneOidc || !twoOidc || !twoSaml) {
		throw new Error('Expected each declared provider to be selected.');
	}

	expect(oneOidc.sessionMaxAgeSeconds).toBe(1800);
	expect(twoOidc.options.clientId).toBe('team-two');
	expect(twoSaml.options.spEntityId).toBe('finance');
	expect(oneOidc.stateOptions.secret).not.toBe(twoOidc.stateOptions.secret);
	expect(twoOidc.stateOptions.secret).not.toBe(twoSaml.stateOptions.secret);
	expect(config.enterpriseSession(one, 7, oneOidc.sessionScope)?.mechanism).toBe('oidc');
	expect(config.enterpriseSession(two, 9, twoSaml.sessionScope)?.mechanism).toBe('saml');
	expect(config.enterpriseSession(two, 9, oneOidc.sessionScope)).toBeUndefined();
	expect(config.enterpriseLoginAllowed(two, 7, 'oidc')).toBe(false);
	expect(config.enterpriseLoginAllowed(one, 9, 'saml')).toBe(false);
	expect(config.enterpriseSsoRequired(7)).toBe(true);
	expect(config.enterpriseSsoRequired(9)).toBe(false);
	expect(config.enterpriseSsoRequired(10)).toBe(false);
});

test.each([
	['bad JSON', 'invalid'],
	['array workspace registry', '[]'],
	['bad workspace id', '{"-4":{}}'],
	['unsupported workspace key', '{"4":{"unknown":true}}'],
	['nonboolean required policy', '{"4":{"required":"true"}}'],
	['invalid lifetime', '{"4":{"sessionMaxAgeSeconds":0}}'],
	['provider value must be an object', '{"4":{"oidc":true}}'],
	['unknown provider option', '{"4":{"oidc":{"unknown":"value"}}}'],
	['non-string provider option', '{"4":{"oidc":{"OIDC_CLIENT_ID":7}}}'],
])('workspace registry rejects %s at startup', (_label, settings) => {
	expect(() =>
		enterpriseRuntime(workspaceEnvironment({}, { ENTERPRISE_SSO_WORKSPACES: settings })),
	).toThrow('ENTERPRISE_SSO_WORKSPACES');
});

test('workspace registry refuses missing connections and a flat required switch without a connection', () => {
	expect(() => enterpriseRuntime(workspaceEnvironment({ 7: { required: true } }))).toThrow(
		'at least one enabled',
	);
	expect(() =>
		enterpriseRuntime(
			workspaceEnvironment({ 7: { oidc: workspaceOidc } }, { ENTERPRISE_SSO_REQUIRED: 'true' }),
		),
	).toThrow('Workspace 1 requires at least one enabled');
	expect(() =>
		enterpriseRuntime(workspaceEnvironment({ 7: { oidc: workspaceOidc } }), false),
	).toThrow('need an application with workspaces');
	expect(() => enterpriseRuntime(workspaceEnvironment({ 7: { oidc: workspaceOidc } }, {}))).toThrow(
		'requires an enabled workspace SAML connection',
	);
	expect(() =>
		enterpriseRuntime(workspaceEnvironment({ 7: { oidc: { OIDC_CLIENT_ID: 'team' } } })),
	).toThrow('requires issuer');
	expect(() =>
		enterpriseRuntime(
			workspaceEnvironment({ 7: { oidc: workspaceOidc }, 8: { oidc: workspaceOidc } }),
		),
	).toThrow('belong to a single workspace');
	expect(() =>
		enterpriseRuntime(
			workspaceEnvironment({ 7: { oidc: { ...workspaceOidc, OIDC_ALLOW_PRIVATE: 'yes' } } }),
		),
	).toThrow('OIDC_ALLOW_PRIVATE must be true or false');
});

test('production workspace authentication refuses unsafe provider URLs, placeholder secrets and unsigned SAML', () => {
	for (const issuer of [
		'https://10.1.2.3',
		'http://directory.example.test',
		'invalid',
		'https://directory.example.test#fragment',
		'https://directory.example.test?query',
	]) {
		expect(() =>
			enterpriseRuntime(
				workspaceEnvironment({ 7: { oidc: { ...workspaceOidc, OIDC_ISSUER: issuer } } }),
			),
		).toThrow('OIDC_ISSUER must be a valid provider URL');
	}

	expect(() =>
		enterpriseRuntime(
			workspaceEnvironment({ 7: { oidc: { ...workspaceOidc, OIDC_CLIENT_SECRET: 'change-me' } } }),
		),
	).toThrow('replace the generated placeholder');

	const samlRuntime = (saml: Record<string, string>) =>
		enterpriseRuntime(workspaceEnvironment({ 9: { saml } }, {}));

	expect(() =>
		samlRuntime({
			...workspaceSaml,
			SAML_WANT_ASSERTION_SIGNED: 'false',
			SAML_WANT_RESPONSE_SIGNED: 'false',
		}),
	).toThrow('requires an assertion signature');
	expect(() => samlRuntime({ ...workspaceSaml, SAML_SP_PRIVATE_KEY: 'key' })).toThrow(
		'Configure both',
	);
	expect(() =>
		samlRuntime({ ...workspaceSaml, SAML_IDP_SSO_URL: 'http://directory.example.test' }),
	).toThrow('SAML_IDP_SSO_URL must be a valid provider URL');
});

test('single-workspace session limits and revocation apply to both providers without relinking', () => {
	const options = { ...enterpriseEnvironment, ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS: '900' };

	const before = enterpriseRuntime(options);

	const after = enterpriseRuntime({ ...options, ENTERPRISE_SSO_SESSION_REVISION: '2' });

	for (const mechanism of ['oidc', 'saml'] as const) {
		const request = new Request(
			mechanism === 'oidc' ? options.OIDC_REDIRECT_URI : options.SAML_ACS_URL,
		);

		const original = before.enterpriseConnection(request, 1, mechanism);

		const rotated = after.enterpriseConnection(request, 1, mechanism);

		if (!original || !rotated) {
			throw new Error('Expected both enterprise providers.');
		}

		expect(original.sessionMaxAgeSeconds).toBe(900);
		expect(rotated.sessionMaxAgeSeconds).toBe(900);
		expect(rotated.identityScope).toBe(original.identityScope);
		expect(rotated.stateOptions.secret).not.toBe(original.stateOptions.secret);
		expect(after.enterpriseSession(request, 1, original.sessionScope)).toBeUndefined();
		expect(after.enterpriseSession(request, 1, rotated.sessionScope)?.mechanism).toBe(mechanism);
	}
});

test('single-workspace session policy rejects invalid limits and ambiguous workspace overrides', () => {
	for (const name of [
		'ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS',
		'ENTERPRISE_SSO_SESSION_REVISION',
	]) {
		for (const value of ['0', '1.2', '1e2', '9007199254740992']) {
			expect(() => enterpriseRuntime({ ...enterpriseEnvironment, [name]: value })).toThrow(name);
		}

		expect(() =>
			enterpriseRuntime(workspaceEnvironment({ 7: { oidc: workspaceOidc } }, { [name]: '2' })),
		).toThrow('which has no OIDC_* or SAML_* connection');
	}

	expect(() =>
		enterpriseRuntime({
			...enterpriseEnvironment,
			ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS: '1209601',
		}),
	).toThrow('ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS');
	expect(() =>
		enterpriseRuntime(
			workspaceEnvironment(
				{
					9: { saml: { ...workspaceSaml, SAML_DISABLE_REQUESTED_AUTHN_CONTEXT: 'yes' } },
				},
				{},
			),
		),
	).toThrow('SAML_DISABLE_REQUESTED_AUTHN_CONTEXT');
});

test('workspace session revision and lifetime rotate browser state without orphaning identity links', () => {
	const request = new Request('https://one.example.test/login');

	const build = (settings: object) =>
		enterpriseRuntime(workspaceEnvironment({ 7: { oidc: workspaceOidc, ...settings } }), true, {
			saml: false,
		});

	const original = build({}).enterpriseConnection(request, 7, 'oidc');

	if (!original) {
		throw new Error('Missing OIDC connection.');
	}

	for (const settings of [{ sessionRevision: 2 }, { sessionMaxAgeSeconds: 900 }]) {
		const changed = build(settings);

		const connection = changed.enterpriseConnection(request, 7, 'oidc');

		expect(connection?.identityScope).toBe(original.identityScope);
		expect(connection?.stateOptions.secret).not.toBe(original.stateOptions.secret);
		expect(changed.enterpriseSession(request, 7, original.sessionScope)).toBeUndefined();
		expect(connection?.sessionScope).toBe(
			build(settings).enterpriseConnection(request, 7, 'oidc')?.sessionScope,
		);
	}

	for (const sessionRevision of [0, -1, '1', 1.25, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => build({ sessionRevision })).toThrow('sessionRevision');
	}
});

test('token-only apps confirm with their signing key and the configured lifetime', () => {
	const config = createAuthRuntimeConfig(
		{
			environment: { TOKEN_HASH_PEPPER: 'fixture-owned-pepper', PASSWORD_CONFIRM_TIMEOUT: '60' },
			production: true,
			signatureSecret: 'signature-secret',
		},
		{ ...features, cookie: false },
	);

	expect(config.passwordConfirmation.secret).toBe('signature-secret');
	expect(config.passwordConfirmation.ttlSeconds).toBe(60);
});

test('a selected provider that no workspace maps is refused', () => {
	expect(() => enterpriseRuntime(workspaceEnvironment({ 7: {} }))).toThrow(
		'OIDC sign-in requires an enabled workspace OIDC connection.',
	);
});

const mappedWorkspace = (hosts: string) => ({
	oidc: {
		OIDC_ISSUER: 'https://idp.example.test/two',
		OIDC_CLIENT_ID: 'two',
		OIDC_CLIENT_SECRET: 'two-secret',
		OIDC_REDIRECT_URI: `https://${hosts}.example.test/callback`,
	},
});

test('the workspace map adds workspaces beside workspace 1 of the flat settings', () => {
	const config = enterpriseRuntime({
		...enterpriseEnvironment,
		ENTERPRISE_SSO_WORKSPACES: JSON.stringify({ 2: mappedWorkspace('two') }),
	});

	const request = (url: string) => new Request(url);

	expect(
		config.enterpriseLoginAllowed(request('https://oidc.example.test:8443/callback'), 1, 'oidc'),
	).toBe(true);
	expect(config.enterpriseLoginAllowed(request('https://saml.example.test/acs'), 1, 'saml')).toBe(
		true,
	);
	expect(
		config.enterpriseLoginAllowed(request('https://two.example.test/callback'), 2, 'oidc'),
	).toBe(true);
});

test.each([
	['its OIDC connection', {}],
	['its required policy', { ENTERPRISE_SSO_REQUIRED: 'true' }],
	['its session lifetime', { ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS: '60' }],
])('workspace 1 cannot be in the map and also have %s set flat', (_setting, extra) => {
	const base =
		Object.keys(extra).length === 0
			? enterpriseEnvironment
			: { TOKEN_HASH_PEPPER: 'fixture-owned-pepper', ...extra };

	expect(() =>
		enterpriseRuntime({
			...base,
			ENTERPRISE_SSO_WORKSPACES: JSON.stringify({ 1: mappedWorkspace('one') }),
		}),
	).toThrow('Workspace 1 is configured by both');
});

test('the session cookie takes its name and length from the environment', () => {
	const sessionCookie = (environment: Record<string, string>) =>
		createAuthRuntimeConfig(
			{ environment: { APP_ENV: 'test', ...environment }, production: false },
			features,
		).sessionCookie;

	expect(sessionCookie({})).toEqual({
		cookieName: 'strata_session',
		maxAgeSeconds: 14 * 24 * 60 * 60,
		production: false,
	});
	expect(sessionCookie({ APP_KEY_PREFIX: 'shop' }).cookieName).toBe('shop_session');
	expect(
		sessionCookie({ APP_KEY_PREFIX: 'shop', SESSION_COOKIE_NAME: ' custom ' }).cookieName,
	).toBe('custom');
	expect(sessionCookie({ SESSION_TTL_SECONDS: '600' }).maxAgeSeconds).toBe(600);
});

test('front-end links name a workspace only where there are workspaces', () => {
	const options = { environment: { APP_ENV: 'test' }, production: false };

	const links = { resetPassword: 'https://{workspace}.front.test/reset', verifyEmail: undefined };

	const build = (workspaces: boolean) =>
		createAuthRuntimeConfig(
			{ ...options, sessionSecret: 'x'.repeat(40) },
			{ cookie: true, token: false, workspaces, links },
		);

	expect(build(true).links).toEqual(links);
	expect(() => build(false)).toThrow('which needs an application with workspaces');
});

test('front-end links may follow the environment the application starts with', () => {
	const build = (links: AuthRuntimeFeatures['links'], front?: string) =>
		createAuthRuntimeConfig(
			{
				environment: { APP_ENV: 'test', ...(front ? { FRONT_URL: front } : {}) },
				production: false,
				sessionSecret: 'x'.repeat(40),
			},
			{ cookie: true, token: false, links },
		);

	const links: AuthRuntimeFeatures['links'] = (environment) => ({
		invitation: `${environment.FRONT_URL ?? 'https://front.test'}/join`,
	});

	expect(build(links, 'http://localhost:5173').links).toEqual({
		invitation: 'http://localhost:5173/join',
	});
	expect(build(links).links).toEqual({ invitation: 'https://front.test/join' });
});

test.each([
	['https://user:pw@front.test/reset', 'credentials'],
	['https://user@front.test/reset', 'credentials'],
	['https://front.test/reset ', 'spaces'],
	['https://front.test/re set', 'spaces'],
	['https://front.test/reset\nX', 'spaces'],
	['https://front.test/reset\u0000', 'spaces'],
	['https://front.test/reset?from=mail', 'a query'],
	['/reset', 'no origin'],
])('the front-end link %j is refused at start: %s', (address) => {
	expect(() =>
		createAuthRuntimeConfig(
			{ environment: { APP_ENV: 'test' }, production: false, sessionSecret: 'x'.repeat(40) },
			{ cookie: true, token: false, links: { resetPassword: address } },
		),
	).toThrow('"links.resetPassword" must be an absolute http or https URL');
});

test('in production a front-end link uses https, or http on localhost for a trial', () => {
	const build = (resetPassword: string, production: boolean) =>
		createAuthRuntimeConfig(
			{
				environment: { APP_ENV: 'test', TOKEN_HASH_PEPPER: 'fixture-owned-pepper' },
				production,
				sessionSecret: 'x'.repeat(40),
			},
			{ cookie: true, token: false, links: { resetPassword } },
		).links.resetPassword;

	for (const address of [
		'https://front.test/reset',
		'http://localhost:5173/reset',
		'http://front.localhost/reset',
		'http://localhost',
	]) {
		expect(build(address, true)).toBe(address);
	}

	for (const address of [
		'http://front.test/reset',
		'http://localhost.front.test/reset',
		'http://front.test/x.localhost/',
		'http://notlocalhost/reset',
		'http://front.test#.localhost',
		'http://front.test\\.localhost/',
	]) {
		expect(build(address, false)).toBe(address);
		expect(() => build(address, true)).toThrow('"links.resetPassword" must be an https URL');
	}
});

test('front-end links that are no object are refused by name', () => {
	// The setting comes from an application the compiler may not have checked.
	for (const links of [null, 'https://front.test', []]) {
		const selected = { cookie: true, token: false };

		Reflect.set(selected, 'links', links);

		expect(() =>
			createAuthRuntimeConfig(
				{ environment: { APP_ENV: 'test' }, production: false, sessionSecret: 'x'.repeat(40) },
				selected,
			),
		).toThrow('"links" must be an object');
	}
});
