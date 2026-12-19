import { jwtEnvSchema, jwtOptionsFromEnvironment } from '@getstrata/core/auth/jwt';
import {
	isOidcIdTokenAlgorithm,
	isOidcTokenAuthMethod,
} from '@getstrata/core/auth/oauth/oidcProvider';
import {
	passwordConfirmCookieName,
	passwordConfirmTtlSeconds,
	type PasswordConfirmWriteOptions,
} from '@getstrata/core/auth/passwordConfirmCookie';
import type { readSamlEnvOptions } from '@getstrata/core/auth/saml/samlServiceProvider';
import { resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import { resolveEnv } from '@getstrata/core/config/envSchema';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import { requireConfiguredSecret } from '@getstrata/core/runtime/appKeyPrefix';
import { createScimTokenResolver } from '@getstrata/core/security/scimTenantTokens';
import { resolveDefaultTokenExpiryDays } from '@getstrata/core/security/tokenExpiry';

import { enterpriseCallbackHost } from './enterpriseIdentity';

export interface AuthRuntimeOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly production: boolean;
	readonly jwtSecret: string;
	readonly sessionSecret?: string;
	readonly signatureSecret?: string;
	readonly oauthStateSecret?: string;
	readonly passwordConfirmation?: PasswordConfirmWriteOptions;
	readonly apiTokenScheme?: string;
}

export interface AuthRuntimeFeatures {
	readonly users: boolean;
	readonly cookie: boolean;
	readonly token: boolean;
	readonly jwt: boolean;
	readonly signedUrls: boolean;
	readonly github?: boolean;
	readonly oidc?: boolean;
	readonly saml?: typeof readSamlEnvOptions;
	readonly scim?: boolean;
	readonly passwordConfirmFallbackPath?: string;
}

/** Resolve security options once at composition, before any request can observe them. */
export function createAuthRuntimeConfig(
	options: AuthRuntimeOptions,
	features: AuthRuntimeFeatures,
) {
	const env = Object.freeze({ ...options.environment });

	// Validated whether or not the feature is on, as boot validates every framework variable.
	const tokenExpiryDays = resolveDefaultTokenExpiryDays(env.API_TOKEN_DEFAULT_EXPIRY_DAYS);

	const numeric = resolveEnv(jwtEnvSchema, env);

	if (features.jwt && !options.jwtSecret.trim()) {
		throw new TypeError('Set JWT_SECRET (32+ characters) for JWT authentication.');
	}

	if (features.cookie && !options.sessionSecret?.trim()) {
		throw new TypeError('SESSION_SECRET is required for cookie authentication.');
	}

	const secretsEnv: Readonly<Record<string, string | undefined>> = Object.freeze({
		...env,
		...(options.sessionSecret ? { SESSION_SECRET: options.sessionSecret } : {}),
	});

	const configuredAppUrl = env.APP_URL ?? 'http://localhost:3000';

	const appUrl = configuredAppUrl.endsWith('/') ? configuredAppUrl.slice(0, -1) : configuredAppUrl;

	const production = options.production;

	// A key no enabled feature requires is still resolved from its own variables. Production
	// leaves an unconfigured one blank rather than borrowing another key: every signer refuses
	// a blank key, so a route that needs it fails instead of signing with a guessable one.
	const productionKeys = production || isProductionEnv(secretsEnv);

	const secretFor = (required: boolean, keys: readonly string[], developmentKind: string) =>
		required || !productionKeys || keys.some((key) => secretsEnv[key]?.trim())
			? requireConfiguredSecret([...keys], developmentKind, secretsEnv)
			: '';

	const github = features.github && features.cookie ? env : undefined;

	const oidc = features.oidc && features.cookie ? env : undefined;

	const saml = features.cookie && env.FEATURE_SAML === 'true' ? features.saml : undefined;

	const scim = features.scim === true && env.FEATURE_SCIM === 'true';

	const samlOptions = saml?.(env);

	const oidcRedirectUri = oidc?.OIDC_REDIRECT_URI?.trim() || `${appUrl}/auth/oidc/callback`;

	const oidcConfigured =
		oidc?.OIDC_CLIENT_ID && oidc.OIDC_CLIENT_SECRET && env.FEATURE_OAUTH === 'true';

	const idTokenAlgorithm = oidc?.OIDC_ID_TOKEN_ALGORITHM?.trim() || 'RS256';

	const tokenAuthMethod = oidc?.OIDC_TOKEN_AUTH_METHOD?.trim() || 'client_secret_post';

	const enterpriseWorkspaceId = Number(env.ENTERPRISE_SSO_WORKSPACE_ID?.trim() || '1');

	if (!isOidcIdTokenAlgorithm(idTokenAlgorithm)) {
		throw new TypeError('OIDC_ID_TOKEN_ALGORITHM must be RS256, PS256, or ES256.');
	}

	if (!isOidcTokenAuthMethod(tokenAuthMethod)) {
		throw new TypeError(
			'OIDC_TOKEN_AUTH_METHOD must be client_secret_post or client_secret_basic.',
		);
	}

	if (
		(oidcConfigured || samlOptions) &&
		(!Number.isSafeInteger(enterpriseWorkspaceId) || enterpriseWorkspaceId < 1)
	) {
		throw new TypeError('ENTERPRISE_SSO_WORKSPACE_ID must be a positive workspace id.');
	}

	const enterpriseHost = Object.freeze({
		oidc: oidcConfigured ? enterpriseCallbackHost(oidcRedirectUri, productionKeys) : undefined,
		saml: samlOptions ? enterpriseCallbackHost(samlOptions.acsUrl, productionKeys) : undefined,
	});

	const sessionCookie = Object.freeze({
		cookieName:
			env.SESSION_COOKIE_NAME?.trim() || `${env.APP_KEY_PREFIX?.trim() || 'strata'}_session`,
		production,
	});

	return Object.freeze({
		sessionCookie,
		sessionEnabled: features.cookie,
		tokenEnabled: features.token,
		jwtEnabled: features.jwt,
		basicEnabled: (features.token || features.jwt) && env.AUTH_BASIC_ENABLED === 'true',
		tokenPepper: features.users
			? resolveTokenPepper({ ...env, ...(production ? { APP_ENV: 'production' } : {}) })
			: '',
		registrationEnabled: env.FEATURE_REGISTRATION === 'true',
		scimEnabled: scim,
		redisUrl: env.REDIS_URL,
		samlEnabled: Boolean(saml),
		oauthEnabled: Boolean(github || oidc) && env.FEATURE_OAUTH === 'true',
		appName: env.APP_NAME ?? 'Strata',
		appUrl,
		saml: samlOptions ? Object.freeze(samlOptions) : undefined,
		enterpriseWorkspaceId,
		enterpriseLoginAllowed(request: Request, tenantId: number, mechanism: 'oidc' | 'saml') {
			const forwarded =
				currentRequestMeta().forwardedHostTrusted === true
					? request.headers.get('x-forwarded-host')
					: null;

			const host = forwarded ?? request.headers.get('host') ?? new URL(request.url).host;

			return tenantId === enterpriseWorkspaceId && enterpriseHost[mechanism] === host.toLowerCase();
		},
		github: Object.freeze({
			clientId: github?.GITHUB_CLIENT_ID?.trim() ?? '',
			clientSecret: github?.GITHUB_CLIENT_SECRET?.trim() ?? '',
			redirectUri: github?.GITHUB_REDIRECT_URI?.trim() || `${appUrl}/auth/github/callback`,
			production,
			userAgent: github?.APP_USER_AGENT?.trim() || env.APP_KEY_PREFIX?.trim() || 'strata',
		}),
		oidc: Object.freeze({
			issuer: oidc?.OIDC_ISSUER?.trim() ?? '',
			clientId: oidc?.OIDC_CLIENT_ID?.trim() ?? '',
			clientSecret: oidc?.OIDC_CLIENT_SECRET?.trim() ?? '',
			redirectUri: oidcRedirectUri,
			idTokenAlgorithm,
			tokenAuthMethod,
			emailClaim: oidc?.OIDC_EMAIL_CLAIM?.trim() || undefined,
			emailVerifiedClaim: oidc?.OIDC_EMAIL_VERIFIED_CLAIM?.trim() || undefined,
			trustProviderEmail: oidc?.OIDC_TRUST_PROVIDER_EMAIL === 'true',
			identityNamespace: oidc?.OIDC_IDENTITY_NAMESPACE?.trim() || undefined,
			networkPolicy: Object.freeze({
				production,
				allowPrivate: oidc?.OIDC_ALLOW_PRIVATE === 'true',
			}),
		}),
		throttleNamespace: env.APP_KEY_PREFIX?.trim() || 'strata',
		scimTenantForToken: scim ? createScimTokenResolver(env) : () => null,
		tokenExpiryDays: features.token ? tokenExpiryDays : null,
		jwtTtlSeconds: features.jwt ? (numeric.JWT_TTL_SECONDS ?? 3600) : 3600,
		jwtSecret: features.jwt ? options.jwtSecret : '',
		jwt: features.jwt
			? jwtOptionsFromEnvironment({ ...env, JWT_SECRET: options.jwtSecret })
			: undefined,
		signatureSecret:
			options.signatureSecret ??
			secretFor(
				features.signedUrls,
				['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
				'signed-url-secret',
			),
		oauth: Object.freeze({
			secret:
				options.oauthStateSecret ??
				secretFor(features.cookie, ['OAUTH_STATE_SECRET', 'SESSION_SECRET'], 'oauth-state-secret'),
			production,
		}),
		passwordConfirmation: Object.freeze({
			...(options.passwordConfirmation
				? { ...options.passwordConfirmation }
				: {
						secret: secretFor(
							features.cookie,
							['SESSION_SECRET', 'OAUTH_STATE_SECRET'],
							'session-secret',
						),
						cookieName: features.cookie
							? passwordConfirmCookieName(env)
							: 'strata_password_confirmed',
						ttlSeconds: features.cookie ? passwordConfirmTtlSeconds(env) : 10800,
						production,
						...(features.cookie ? { sessionCookie } : {}),
						...(features.passwordConfirmFallbackPath
							? { fallbackPath: features.passwordConfirmFallbackPath }
							: {}),
					}),
			apiTokenScheme: options.apiTokenScheme ?? options.passwordConfirmation?.apiTokenScheme,
		}),
	});
}
