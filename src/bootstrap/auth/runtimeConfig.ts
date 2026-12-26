import {
	passwordConfirmCookieName,
	passwordConfirmTtlSeconds,
	type PasswordConfirmWriteOptions,
} from '#core/auth/passwordConfirmCookie';
import { sessionTtlSeconds } from '#core/auth/sessionCookie';
import { resolveTokenPepper } from '#core/auth/tokenHash';
import { isProductionEnv } from '#core/runtime/appEnv';
import { requireConfiguredSecret } from '#core/runtime/appKeyPrefix';
import { createScimTokenResolver } from '#core/security/scimTenantTokens';
import { resolveDefaultTokenExpiryDays } from '#core/security/tokenExpiry';

import { createEnterpriseConfig } from './enterpriseConfig';

interface AuthRuntimeOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly production: boolean;
	readonly sessionSecret?: string;
	readonly signatureSecret?: string;
	readonly oauthStateSecret?: string;
	readonly passwordConfirmation?: PasswordConfirmWriteOptions;
	readonly apiTokenScheme?: string;
	/** Leave a provider with missing settings unconnected instead of refusing. */
	readonly deferProviderSettings?: boolean;
}

export interface AuthRuntimeFeatures {
	readonly users: boolean;
	readonly tenantTable?: boolean;
	readonly cookie: boolean;
	readonly token: boolean;
	readonly signedUrls: boolean;
	readonly github?: boolean;
	readonly oidc?: boolean;
	readonly saml?: boolean;
	readonly scim?: boolean;
	/** Public password registration and first-time federated provisioning. */
	readonly registration?: boolean;
	/** On unless `false`. */
	readonly emailVerification?: boolean;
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

	const oidc = features.oidc === true && features.cookie;

	const saml = features.cookie && features.saml === true;

	const scim = features.scim === true;

	const oauth = Object.freeze({
		secret:
			options.oauthStateSecret ??
			secretFor(features.cookie, ['OAUTH_STATE_SECRET', 'SESSION_SECRET'], 'oauth-state-secret'),
		production,
	});

	const enterprise = createEnterpriseConfig(
		env,
		{ oidc, saml },
		appUrl,
		oauth,
		productionKeys,
		features.tenantTable === true,
		options.deferProviderSettings === true,
	);

	const sessionCookie = Object.freeze({
		cookieName:
			env.SESSION_COOKIE_NAME?.trim() || `${env.APP_KEY_PREFIX?.trim() || 'strata'}_session`,
		maxAgeSeconds: sessionTtlSeconds(env),
		production,
	});

	// Signs account links, MFA setup tokens and password confirmations, each under its own
	// derived key, so token-only apps confirm with the variables they already set.
	const signatureSecret =
		options.signatureSecret ??
		secretFor(
			features.signedUrls,
			['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
			'signed-url-secret',
		);

	return Object.freeze({
		sessionCookie,
		sessionEnabled: features.cookie,
		tokenEnabled: features.token,
		basicEnabled: features.token && env.AUTH_BASIC_ENABLED === 'true',
		tokenPepper: features.users
			? resolveTokenPepper({ ...env, ...(production ? { APP_ENV: 'production' } : {}) })
			: '',
		registrationEnabled: features.registration === true,
		emailVerification: features.users && features.emailVerification !== false,
		scimEnabled: scim,
		/** The provisioning and sign-in providers this boot serves. */
		providers: Object.freeze({
			github: features.github === true && features.cookie,
			oidc,
			saml,
			scim,
		}),
		redisUrl: env.REDIS_URL,
		...enterprise,
		oauthEnabled: Boolean(github || oidc),
		appName: env.APP_NAME ?? 'Strata',
		appUrl,
		github: Object.freeze({
			clientId: github?.GITHUB_CLIENT_ID?.trim() ?? '',
			clientSecret: github?.GITHUB_CLIENT_SECRET?.trim() ?? '',
			redirectUri: github?.GITHUB_REDIRECT_URI?.trim() || `${appUrl}/auth/github/callback`,
			production,
			userAgent: github?.APP_USER_AGENT?.trim() || env.APP_KEY_PREFIX?.trim() || 'strata',
		}),
		throttleNamespace: env.APP_KEY_PREFIX?.trim() || 'strata',
		scimTenantForToken: scim ? createScimTokenResolver(env) : () => null,
		tokenExpiryDays: features.token ? tokenExpiryDays : null,
		signatureSecret,
		oauth,
		passwordConfirmation: Object.freeze({
			...(options.passwordConfirmation
				? { ...options.passwordConfirmation }
				: {
						secret: signatureSecret,
						cookieName: passwordConfirmCookieName(env),
						ttlSeconds: passwordConfirmTtlSeconds(env),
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
