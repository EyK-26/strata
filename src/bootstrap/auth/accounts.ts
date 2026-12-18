import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { intendedUrlCookieOptionsFromEnvironment } from '@getstrata/core/auth/intendedUrlCookie';
import { OidcProvider } from '@getstrata/core/auth/oauth/oidcProvider';
import type { PasswordConfirmWriteOptions } from '@getstrata/core/auth/passwordConfirmCookie';
import {
	createSamlServiceProvider,
	createSqlSamlAssertionReplayStore,
} from '@getstrata/core/auth/saml/samlServiceProvider';
import type { ExecutionPersistence } from '@getstrata/core/contracts/persistence';
import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { csrfTokenOptionsFromEnvironment } from '@getstrata/core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '@getstrata/core/http/flashSession';
import { throttleUnavailableResponse } from '@getstrata/core/http/throttleMiddleware';
import type { MailSender } from '@getstrata/core/mail/mailer';
import { AuthEvents } from '@getstrata/core/security/securityEvents';
import { resolveTenant } from '@getstrata/core/tenant/resolveTenant';

import {
	createWorkspacePolicy,
	type WorkspaceGrants,
	workspaceMetadata,
} from '../membershipService';
import type { MetadataFactory, MetadataPorts } from '../persistenceContracts';
import { createPersistentAuthManager, type MetadataAuthOptions } from '../providers/auth';
import { createCookieSessionAuthManager } from '../web/session';

import {
	type AccountPersistence,
	accountRole,
	type defineAccountDirectory,
} from './accountDirectory';
import { type AuthRuntimeFeatures, createAuthRuntimeConfig } from './runtimeConfig';

export type AccountServicesOptions = Omit<
	MetadataAuthOptions,
	'mechanisms' | 'sessionGuard' | 'mfaSecrets'
> & {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly sessionSecret?: string;
	readonly signatureSecret?: string;
	readonly resolveTenant?: MetadataPorts['tenant'];
	readonly oauthStateSecret?: string;
	readonly passwordConfirmation?: PasswordConfirmWriteOptions;
	/** The application's mail sender: account mail goes through the application's driver. */
	readonly mail: MailSender;
};

type AccountGuard = 'api' | 'jwt' | 'session';

/** Select credentials once. An empty list creates a guest application. */
export function defineAuth(
	config: Pick<AuthRuntimeFeatures, 'github' | 'oidc' | 'scim' | 'saml'> & {
		readonly guards: readonly AccountGuard[];
	},
) {
	const guards = Object.freeze([...config.guards]);

	if (
		new Set(guards).size !== guards.length ||
		guards.some((guard) => !['api', 'jwt', 'session'].includes(guard))
	) {
		throw new TypeError('Expected distinct api, jwt or session guards.');
	}

	const users = guards.length > 0;

	return Object.freeze({
		...config,
		guards,
		users,
		signedUrls: users,
		cookie: guards.includes('session'),
		token: guards.includes('api'),
		jwt: guards.includes('jwt'),
	});
}

export type AccountRuntime = ReturnType<typeof createAuthRuntimeConfig>;

export type AccountConfig = AuthRuntimeFeatures & {
	readonly guards: MetadataAuthOptions['mechanisms'];
	readonly workspaceGrants?: WorkspaceGrants;
	readonly tenantTable: boolean;
	readonly serverViews: boolean;
	readonly passwordConfirmFallbackPath?: string;
};

function runtime(options: Omit<AccountServicesOptions, 'mail'>, authConfig: AccountConfig) {
	const env = Object.freeze({ ...options.environment });

	if (!authConfig.saml && env.FEATURE_SAML === 'true') {
		throw new Error('SAML was not selected. Generate this feature with --saml before enabling it.');
	}

	const events = options.authEvents ?? new AuthEvents();

	const snapshot = Object.freeze({
		...options,
		abilities: Object.freeze({
			admin: Object.freeze([...options.abilities.admin]),
			member: Object.freeze([...options.abilities.member]),
		}),
	});

	const config: AccountRuntime = createAuthRuntimeConfig(options, authConfig);

	return { env, events, snapshot, config };
}

export function createGuestServices(
	options: Omit<AccountServicesOptions, 'mail'>,
	authConfig: AccountConfig,
) {
	if (authConfig.users || authConfig.guards.length) {
		throw new TypeError('Guest authentication requires an empty guard list.');
	}

	const { env, events, snapshot, config } = runtime(options, authConfig);

	const metadata: MetadataFactory = (ports) => {
		const auth = new AuthManager(new GuestGuard(snapshot), {
			roleAbilities: snapshot.roleAbilities,
		});

		return {
			authenticate: (request) => auth.authenticate(request),
			memberships: async () => Object.freeze([]),
			userTenantId: async () => 1,
			tenant: authConfig.tenantTable
				? (snapshot.resolveTenant ?? ((id) => resolveTenant(ports.database, id)))
				: async (id) => ({ id, slug: 'default' }),
		};
	};

	return Object.freeze({
		config,
		events,
		roleAbilities: snapshot.roleAbilities,
		metadata,
		csrf: csrfTokenOptionsFromEnvironment(env),
		intendedUrl: intendedUrlCookieOptionsFromEnvironment(env),
		...(authConfig.serverViews ? { flash: flashSessionOptionsFromEnvironment(env) } : {}),
	});
}

export function createAccountServices(
	options: AccountServicesOptions,
	authConfig: AccountConfig,
	accounts: ReturnType<typeof defineAccountDirectory>,
) {
	const { withAuthIdentifier, rls } = accounts;

	const { workspaceGrants } = authConfig;

	if (!authConfig.users || authConfig.token !== accounts.hasTokens) {
		throw new TypeError('Account models must match the configured guards.');
	}

	const { mail } = options;

	if (typeof mail?.send !== 'function') {
		throw new TypeError('Account services require the application mail sender.');
	}

	const { env, events, snapshot, config } = runtime(options, authConfig);

	const workspace = workspaceGrants
		? createWorkspacePolicy(snapshot.roleAbilities('member'), workspaceGrants)
		: undefined;

	const fieldEncryption = createFieldEncryptionCodec(env),
		mfaSecrets = createMfaSecretCodec(env);

	// One codec for every account email read and write; refuses encryption without a lookup column.
	const emails = accounts.bindEmails(fieldEncryption);

	const { createAccountDirectory } = emails;

	const session = (ports: AccountPersistence) => {
		if (!authConfig.cookie || !snapshot.sessionSecret?.trim()) {
			throw new TypeError('SESSION_SECRET is required for cookie authentication.');
		}

		return createCookieSessionAuthManager({
			authEvents: events,
			roleAbilities: snapshot.roleAbilities,
			selected: ports.database,
			policy: ports.policy,
			secret: snapshot.sessionSecret,
			production: snapshot.production,
			rls,
			cookieName: config.sessionCookie.cookieName,
			mapUser: (user) => ({
				id: user.id,
				// A row without a name falls back to its stored email, which may be ciphertext.
				name: user.name === user.email ? emails.revealEmail(user.email) : user.name,
				email: emails.revealEmail(user.email),
				authVersion: user.auth_version,
				isActive: user.is_active,
				mfaEnabled: user.mfa_enabled === true,
				role: accountRole(user.is_admin, user.mfa_enabled, user.email_verified_at),
				...(user.email_verified_at !== undefined
					? { emailVerifiedAt: user.email_verified_at }
					: {}),
			}),
		});
	};

	const credentialAdmission =
		snapshot.credentialAdmission ?? (async () => throttleUnavailableResponse());

	// One provider per application: it owns the discovery and JWKS caches across requests.
	const { issuer, clientId, clientSecret, redirectUri, networkPolicy } = config.oidc;

	const oidc =
		issuer && clientId && clientSecret
			? new OidcProvider({
					name: 'oidc',
					issuer,
					clientId,
					clientSecret,
					redirectUri,
					networkPolicy,
				})
			: null;

	const metadata: MetadataFactory = (ports: ExecutionPersistence) => {
		const directory = createAccountDirectory(ports, config.tokenPepper);

		const auth = createPersistentAuthManager(
			directory,
			{
				...snapshot,
				...(workspace && authConfig.token
					? { credentialCeiling: workspace.credentialCeiling }
					: {}),
				authEvents: events,
				jwt: config.jwt,
				tokenPepper: config.tokenPepper,
				credentialAdmission,
				mfaSecrets,
				mechanisms:
					(authConfig.token || authConfig.jwt) && env.AUTH_BASIC_ENABLED === 'true'
						? [...authConfig.guards, 'basic']
						: authConfig.guards,
				...(authConfig.cookie ? { sessionGuard: session(ports) } : {}),
			},
			(id, write) => withAuthIdentifier(ports, id, write),
		);

		return {
			authenticate: (request) => auth.authenticate(request),
			...(workspace
				? workspaceMetadata(ports, workspace.abilities)
				: { memberships: async () => Object.freeze([]), userTenantId: async () => 1 }),
			tenant: authConfig.tenantTable
				? (snapshot.resolveTenant ?? ((id) => resolveTenant(ports.database, id)))
				: async (id) => ({ id, slug: 'default' }),
		};
	};

	return Object.freeze({
		config,
		events,
		workspace,
		roleAbilities: snapshot.roleAbilities,
		metadata,
		csrf: csrfTokenOptionsFromEnvironment(env),
		intendedUrl: intendedUrlCookieOptionsFromEnvironment(env),
		...(authConfig.serverViews ? { flash: flashSessionOptionsFromEnvironment(env) } : {}),
		fieldEncryption,
		mfaSecrets,
		credentialAdmission,
		mail,
		oidc,
		saml: (ports: AccountPersistence) => {
			if (!config.saml) {
				throw new Error('SAML is not configured.');
			}

			return createSamlServiceProvider({
				...config.saml,
				replayStore: createSqlSamlAssertionReplayStore(ports.database),
			});
		},
		directory: (ports: AccountPersistence) => createAccountDirectory(ports, config.tokenPepper),
		/** Account email storage, lookup and locked reads bound to this application's keyring. */
		accounts: emails,
		session,
	});
}

export {
	defineAccountDirectory,
	type AccountRecord,
	type AccountPersistence,
} from './accountDirectory';
