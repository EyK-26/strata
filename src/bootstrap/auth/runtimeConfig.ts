import {
	passwordConfirmCookieName,
	passwordConfirmTtlSeconds,
	type PasswordConfirmWriteOptions,
} from '#core/auth/passwordConfirmCookie';
import { sessionTtlSeconds } from '#core/auth/sessionCookie';
import { resolveTokenPepper } from '#core/auth/tokenHash';
import { isProductionEnv } from '#core/runtime/appEnv';
import { appKeyPrefix, requireConfiguredSecret } from '#core/runtime/appKeyPrefix';
import {
	createScimTokenResolver,
	parseScimWorkspaceTokens,
} from '#core/security/scimWorkspaceTokens';
import { resolveDefaultTokenExpiryDays } from '#core/security/tokenExpiry';

import { type AccountLinksSetting, resolveAccountLinks } from './accountLinks';
import { createEnterpriseConfig } from './enterpriseConfig';

/** What an environment gives the account services. */
export interface AuthRuntimeOptions {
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
	readonly workspaces?: boolean;
	readonly cookie: boolean;
	readonly token: boolean;
	readonly github?: boolean;
	readonly oidc?: boolean;
	readonly saml?: boolean;
	readonly scim?: boolean;
	/** Public password registration and first-time federated provisioning. */
	readonly registration?: boolean;
	/** On unless `false`. */
	readonly emailVerification?: boolean;
	readonly passwordConfirmFallbackPath?: string;
	/** Front-end pages the account mails lead to instead of the application's own. */
	readonly links?: AccountLinksSetting;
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

	// Without cookies no route signs OAuth state. Production then leaves an unconfigured key
	// blank: the signer refuses it, so a route that needs it fails instead of signing.
	const productionKeys = production || isProductionEnv(secretsEnv);

	const oauthKeys = ['OAUTH_STATE_SECRET', 'SESSION_SECRET'];

	const oauthSecret =
		features.cookie || !productionKeys || oauthKeys.some((key) => secretsEnv[key]?.trim())
			? requireConfiguredSecret(oauthKeys, 'oauth-state-secret', secretsEnv)
			: '';

	const github = features.github && features.cookie ? env : undefined;

	const oidc = features.oidc === true && features.cookie;

	const saml = features.cookie && features.saml === true;

	const scim = features.scim === true;

	const otherDirectory =
		scim && !features.workspaces
			? [...parseScimWorkspaceTokens(env.SCIM_WORKSPACE_TOKENS).keys()].find((id) => id !== 1)
			: undefined;

	if (otherDirectory !== undefined) {
		throw new TypeError(
			`SCIM_WORKSPACE_TOKENS names workspace ${otherDirectory}, but without workspaces only workspace 1 exists.`,
		);
	}

	const oauth = Object.freeze({
		secret: options.oauthStateSecret ?? oauthSecret,
		production,
	});

	const enterprise = createEnterpriseConfig(
		env,
		{ oidc, saml },
		appUrl,
		oauth,
		productionKeys,
		features.workspaces === true,
		options.deferProviderSettings === true,
	);

	const sessionCookie = Object.freeze({
		cookieName: env.SESSION_COOKIE_NAME?.trim() || `${appKeyPrefix(env)}_session`,
		maxAgeSeconds: sessionTtlSeconds(env),
		production,
	});

	// Signs account links, MFA setup tokens and password confirmations, each under its own
	// derived key, so token-only apps confirm with the variables they already set.
	const signatureSecret =
		options.signatureSecret ??
		requireConfiguredSecret(
			['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
			'signed-url-secret',
			secretsEnv,
		);

	return Object.freeze({
		sessionCookie,
		sessionEnabled: features.cookie,
		tokenEnabled: features.token,
		basicEnabled: features.token && env.AUTH_BASIC_ENABLED === 'true',
		tokenPepper: resolveTokenPepper({ ...env, ...(production ? { APP_ENV: 'production' } : {}) }),
		registrationEnabled: features.registration === true,
		emailVerification: features.emailVerification !== false,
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
		links: resolveAccountLinks(features.links, {
			environment: env,
			production,
			workspaces: features.workspaces === true,
		}),
		github: Object.freeze({
			clientId: github?.GITHUB_CLIENT_ID?.trim() ?? '',
			clientSecret: github?.GITHUB_CLIENT_SECRET?.trim() ?? '',
			redirectUri: github?.GITHUB_REDIRECT_URI?.trim() || `${appUrl}/auth/github/callback`,
			production,
			userAgent: github?.APP_USER_AGENT?.trim() || appKeyPrefix(env),
		}),
		throttleNamespace: appKeyPrefix(env),
		scimWorkspaceForToken: scim ? createScimTokenResolver(env) : () => null,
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
