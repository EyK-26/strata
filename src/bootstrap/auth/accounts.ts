import { AuthManager, GuestGuard } from '#core/auth/guard';
import { intendedUrlCookieOptionsFromEnvironment } from '#core/auth/intendedUrlCookie';
import { OidcProvider } from '#core/auth/oauth/oidcProvider';
import type { PasswordConfirmWriteOptions } from '#core/auth/passwordConfirmCookie';
import {
	clearPendingMfaCookie,
	createPendingMfaCookie,
	pendingMfaCookieOptionsFromEnvironment,
	readPendingMfaCookie,
} from '#core/auth/pendingMfaCookie';
import {
	createSamlServiceProvider,
	createSqlSamlAssertionReplayStore,
	createSqlSamlRequestCache,
} from '#core/auth/saml/samlServiceProvider';
import type { ExecutionPersistence } from '#core/contracts/persistence';
import { createServiceToken, type ServiceToken } from '#core/contracts/token';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import {
	type FlashSessionOptions,
	flashSessionOptionsFromEnvironment,
} from '#core/http/flashSession';
import { readBearerToken } from '#core/http/statelessAuth';
import { throttleUnavailableResponse } from '#core/http/throttleMiddleware';
import type { MailSender } from '#core/mail/mailer';
import { AuthEvents } from '#core/security/securityEvents';
import { resolveTenant } from '#core/tenant/resolveTenant';
import { createIdentifierLookups } from '#core/tenant/scopedDatabasePolicy';

import { bootRefusal } from '../bootRefusal';
import {
	createWorkspacePolicy,
	type ModuleAdminGrants,
	type ModuleWorkspaceGrants,
	refuseModuleAdminGrants,
	withModuleWorkspaceGrants,
	type WorkspaceGrants,
	workspaceMetadata,
} from '../membershipService';
import type { MetadataFactory, MetadataPorts } from '../persistenceContracts';
import { type CookieSessionAuthManager, createCookieSessionAuthManager } from '../web/session';
import { createWorkspaceOrigin, type WorkspaceOrigin } from '../workspaceOrigin';

import {
	type AccountDirectoryDefinition,
	type AccountModels,
	type AccountPersistence,
	accountRole,
	type AccountStore,
} from './accountDirectory';
import {
	type AccountFlows,
	type AccountRequestPorts,
	createAccountFlows,
	type PendingMfaProof,
} from './accountFlows';
import type { PasswordResetDispatcher, TenantRunner } from './accountWorkflows';
import {
	type CapabilitySwitch,
	checkAuthSelection,
	resolveSwitches,
	SWITCHABLE,
	type SwitchableCapability,
} from './authSelection';
import { createPersistentAuthManager, type MetadataAuthOptions } from './metadataAuthManager';
import { type AuthRuntimeFeatures, createAuthRuntimeConfig } from './runtimeConfig';
import { createScimHandler } from './scim';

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
	/** Runs the account work of a password reset request after the response. */
	readonly dispatchPasswordReset: PasswordResetDispatcher;
	/** Runs account work in a workspace once the request's transaction has ended. */
	readonly runInTenant: TenantRunner;
	/** Where the account mails of a workspace lead; without it APP_URL serves workspace 1. */
	readonly workspaceOrigin?: WorkspaceOrigin;
	/** The modules' workspace grants, added to the configuration's `workspaceGrants`. */
	readonly moduleWorkspaceGrants?: ModuleWorkspaceGrants;
	/** The abilities of the framework's features that are on, for workspace managers. */
	readonly managerAbilities?: readonly string[];
	/** The modules' platform `admin` grants, refused under row-level security, where they reach no one. */
	readonly moduleAdminGrants?: ModuleAdminGrants;
};

type AccountGuard = 'api' | 'session';

/** The capabilities `defineAuth` switches. */
type AuthFeatureSelection = Pick<AuthRuntimeFeatures, 'emailVerification'> &
	Partial<Record<SwitchableCapability, CapabilitySwitch>> & {
		readonly guards?: readonly AccountGuard[];
		/** The users model. With it, `defineApplication` builds the accounts and registers their routes. */
		readonly model?: AccountModels['model'];
		/** Authenticator codes and recovery codes. On unless `false`. */
		readonly mfa?: boolean;
		readonly passkeys?: boolean;
		/**
		 * Store account addresses encrypted, with `KMS_ENCRYPTION_KEYRING`. Off unless `true`;
		 * a database with accounts is converted by `strata encryption:rotate`.
		 */
		readonly encryptEmail?: boolean;
		readonly workspaceGrants?: WorkspaceGrants;
		readonly roleAbilities?: MetadataAuthOptions['roleAbilities'];
		/** HTTP Authorization scheme for opaque API tokens; defaults to Bearer. */
		readonly apiTokenScheme?: string;
	};

/** What an account provider turns on, read by preflight and the view data. */
export type AccountCapabilityFlags = Readonly<{
	token?: boolean;
	mfa?: boolean;
	passkeys?: boolean;
	encryptEmail?: boolean;
	registration?: boolean;
	github?: boolean;
	oidc?: boolean;
	saml?: boolean;
	scim?: boolean;
}>;

type Selects<G extends readonly AccountGuard[], K extends AccountGuard> = [K] extends [G[number]]
	? true
	: AccountGuard[] extends G
		? boolean
		: false;

/** The selection `defineAuth` returns: each flag is a literal when the guards are. */
type AuthSelection<G extends readonly AccountGuard[], F extends AuthFeatureSelection> = Readonly<
	F & {
		readonly guards: Readonly<G>;
		readonly users: G extends readonly [] ? false : AccountGuard[] extends G ? boolean : true;
		readonly signedUrls: G extends readonly [] ? false : AccountGuard[] extends G ? boolean : true;
		readonly cookie: Selects<G, 'session'>;
		readonly token: Selects<G, 'api'>;
	}
>;

/** Refuses a misspelled key, which a generic constraint alone accepts. */
type KnownKeys<F> = string extends keyof F
	? unknown
	: Record<Exclude<keyof F, keyof AuthFeatureSelection>, never>;

/**
 * Select the guards and account capabilities once. `guards` defaults to the session guard;
 * an empty list creates a guest application.
 */
export function defineAuth<
	const G extends readonly AccountGuard[] = readonly ['session'],
	const F extends AuthFeatureSelection = AuthFeatureSelection,
>(config: F & { readonly guards?: G } & KnownKeys<F>): AuthSelection<G, F>;

export function defineAuth(
	config: AuthFeatureSelection & { readonly guards?: readonly AccountGuard[] },
) {
	const guards = checkAuthSelection(config);

	const users = guards.length > 0;

	const settings: AuthFeatureSelection = config;

	if (settings.passkeys && (settings.mfa === false || settings.emailVerification === false)) {
		throw bootRefusal('defineAuth: "passkeys" needs "mfa" and "emailVerification".');
	}

	if ((settings.github || settings.oidc || settings.saml) && !guards.includes('session')) {
		throw bootRefusal('defineAuth: "github", "oidc" and "saml" sign-in need the "session" guard.');
	}

	if (settings.model && !users) {
		throw bootRefusal('defineAuth: accounts need a users "model" and a guard in "guards".');
	}

	return Object.freeze({
		...config,
		guards,
		users,
		signedUrls: users,
		cookie: guards.includes('session'),
		token: guards.includes('api'),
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

/** An account configuration before a boot has decided its switches. */
export type SwitchedConfig = Omit<AccountConfig, SwitchableCapability> &
	Partial<Record<SwitchableCapability, CapabilitySwitch>>;

function runtime(options: Omit<AccountServicesOptions, 'mail'>, authConfig: AccountConfig) {
	const env = Object.freeze({ ...options.environment });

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

	// A guest application has no workspace roles: module workspace grants are refused.
	withModuleWorkspaceGrants(undefined, options.moduleWorkspaceGrants);

	const { env, events, snapshot, config } = runtime(options, authConfig);

	const metadata: MetadataFactory = (ports) => {
		const auth = new AuthManager(new GuestGuard(snapshot), {
			roleAbilities: snapshot.roleAbilities,
		});

		return {
			authenticate: (request) => auth.authenticate(request),
			workspaceAbilities: () => [],
			memberships: async () => Object.freeze([]),
			tenant: authConfig.tenantTable
				? (snapshot.resolveTenant ?? ((id) => resolveTenant(ports.database, id)))
				: async (id) => ({ id, slug: 'default' }),
		};
	};

	return Object.freeze({
		config,
		events,
		roleAbilities: snapshot.roleAbilities,
		metadata: Object.freeze(Object.assign(metadata, { standardCredentials: true as const })),
		csrf: authConfig.serverViews ? csrfTokenOptionsFromEnvironment(env) : undefined,
		intendedUrl: intendedUrlCookieOptionsFromEnvironment(env),
		...(authConfig.serverViews ? { flash: flashSessionOptionsFromEnvironment(env) } : {}),
	});
}

/** `true` when a configuration value selects a capability, `false` when it cannot, else `boolean`. */
type Selected<V> = [Extract<V, (...args: never) => unknown>] extends [never] ? Fixed<V> : boolean;

type Fixed<V> = [V] extends [undefined | false]
	? false
	: undefined extends V
		? boolean
		: false extends V
			? boolean
			: true;

/** Present when selected, absent when not, optional when the configuration is not literal. */
type Capability<V, T> = [Selected<V>] extends [true]
	? T
	: [Selected<V>] extends [false]
		? { readonly [K in keyof T]?: never }
		: Partial<T>;

/** Present under row-level security too, whether or not the configuration adds abilities. */
type WorkspaceCapability<V> = [Selected<V>] extends [true]
	? { readonly workspace: ReturnType<typeof createWorkspacePolicy> }
	: { readonly workspace?: ReturnType<typeof createWorkspacePolicy> };

type SessionCapability = {
	/** The cookie session manager of these ports. */
	readonly csrf: ReturnType<typeof csrfTokenOptionsFromEnvironment>;
	readonly session: (ports: AccountPersistence) => CookieSessionAuthManager;
};

type StateOptions = AccountRuntime['oauth'];

type OidcCapability = {
	readonly oidc: (
		request: Request,
		workspaceId: number,
	) =>
		| {
				readonly provider: OidcProvider;
				readonly stateOptions: StateOptions;
		  }
		| undefined;
};

type SamlCapability = {
	/** The selected SAML service provider, with the replay and request stores of these ports. */
	readonly saml: (
		request: Request,
		ports: AccountRequestPorts,
	) =>
		| {
				readonly provider: ReturnType<typeof createSamlServiceProvider>;
				readonly stateOptions: StateOptions;
		  }
		| undefined;
};

type BaseAccountServices = {
	readonly config: AccountRuntime;
	readonly events: AuthEvents;
	readonly roleAbilities: (role: string) => string[];
	readonly metadata: MetadataFactory;
	readonly intendedUrl: ReturnType<typeof intendedUrlCookieOptionsFromEnvironment>;
	readonly mfaSecrets: ReturnType<typeof createMfaSecretCodec>;
	readonly credentialAdmission: NonNullable<AccountServicesOptions['credentialAdmission']>;
	readonly mail: MailSender;
	readonly dispatchPasswordReset: PasswordResetDispatcher;
	/** Account email storage, the account directory and locked reads, bound to this application. */
	readonly accounts: AccountStore;
	/** The account workflows the generated controllers map to responses. */
	readonly workflows: AccountFlows;
};

/** The account services of an auth configuration: one member per selected capability. */
export type AccountServices<C extends SwitchedConfig> = Readonly<
	BaseAccountServices &
		Capability<C['cookie'], SessionCapability> &
		Capability<C['serverViews'], { readonly flash: FlashSessionOptions }> &
		WorkspaceCapability<C['workspaceGrants']> &
		Capability<C['oidc'], OidcCapability> &
		Capability<C['saml'], SamlCapability> &
		Capability<C['scim'], { readonly scim: ReturnType<typeof createScimHandler> }>
>;

function createPendingMfaProof(options: AccountServicesOptions, secret: string): PendingMfaProof {
	const snapshot = Object.freeze({
		...pendingMfaCookieOptionsFromEnvironment(options.environment, secret),
		production: options.production,
	});

	return Object.freeze({
		setCookie: (userId: number, authVersion: number, scope?: string) =>
			createPendingMfaCookie(userId, authVersion, snapshot, scope),
		clearCookie: () => clearPendingMfaCookie(snapshot),
		read: (request: Request) => readPendingMfaCookie(request, snapshot),
	});
}

const NO_EXTRA_GRANTS: WorkspaceGrants = Object.freeze({ owner: [], admin: [], member: [] });

export function createAccountServices<const C extends SwitchedConfig>(
	options: AccountServicesOptions,
	authConfig: C,
	accounts: AccountDirectoryDefinition,
): AccountServices<C>;

export function createAccountServices(
	options: AccountServicesOptions,
	selection: SwitchedConfig,
	accounts: AccountDirectoryDefinition,
): AccountServices<AccountConfig> {
	const authConfig: AccountConfig = resolveSwitches(selection, options.environment);

	const { withAuthIdentifier, rls } = accounts;

	if (!rls && authConfig.workspaceGrants) {
		throw new TypeError(
			'`workspaceGrants` adds abilities to workspace roles, which only tenancy "rls" has. Remove it from the auth configuration.',
		);
	}

	// Under row-level security every signed-in identity answers to its workspace membership.
	// `workspaceGrants` only adds abilities to the roles.
	const declared = rls ? (authConfig.workspaceGrants ?? NO_EXTRA_GRANTS) : undefined;

	// A module's platform admin grant reaches no workspace request; it is refused there.
	refuseModuleAdminGrants(declared, options.moduleAdminGrants);

	// The modules' workspace grants join the application's; a shared ability is refused.
	const workspaceGrants = withModuleWorkspaceGrants(declared, options.moduleWorkspaceGrants);

	if (!authConfig.users || authConfig.token !== accounts.hasTokens) {
		throw new TypeError('Account models must match the configured guards.');
	}

	const { mail, dispatchPasswordReset, runInTenant } = options;

	if (typeof mail?.send !== 'function') {
		throw new TypeError('Account services require the application mail sender.');
	}

	if (typeof dispatchPasswordReset !== 'function') {
		throw new TypeError('Account services require password reset dispatch.');
	}

	if (typeof runInTenant !== 'function') {
		throw new TypeError('Account services require a tenant runner.');
	}

	const { env, events, snapshot, config } = runtime(options, authConfig);

	const workspace = workspaceGrants
		? createWorkspacePolicy(
				snapshot.roleAbilities('member'),
				workspaceGrants,
				options.managerAbilities,
			)
		: undefined;

	const mfaSecrets = createMfaSecretCodec(env, { required: accounts.schema.mfa });

	// One keyring and one token pepper for every account read and write; refuses encryption
	// without a keyring and a store without a pepper.
	const store = accounts.bindAccounts(env, config.tokenPepper);

	// Checked at composition by the runtime configuration when cookie sessions are selected.
	const sessionSecret = authConfig.cookie ? (snapshot.sessionSecret ?? '') : '';

	const session = (ports: AccountPersistence) =>
		createCookieSessionAuthManager({
			authEvents: events,
			roleAbilities: snapshot.roleAbilities,
			selected: ports.database,
			policy: ports.policy,
			secret: sessionSecret,
			production: snapshot.production,
			rls,
			cookieName: config.sessionCookie.cookieName,
			maxAgeSeconds: config.sessionCookie.maxAgeSeconds,
			mapUser: (user) => ({
				id: user.id,
				// The session reads the row with SQL, so the address is in its stored form, and a
				// row without a name falls back to it.
				name: user.name === user.email ? store.revealEmail(user.email) : user.name,
				email: store.revealEmail(user.email),
				authVersion: user.auth_version,
				isActive: user.is_active,
				mfaEnabled: user.mfa_enabled === true,
				role: accountRole(user.is_admin, user.mfa_enabled, user.email_verified_at),
				...(user.email_verified_at !== undefined
					? { emailVerifiedAt: user.email_verified_at }
					: {}),
			}),
		});

	const credentialAdmission =
		snapshot.credentialAdmission ?? (async () => throttleUnavailableResponse());

	const tokenScheme = (snapshot.apiTokenScheme ?? 'Bearer').toLowerCase();

	const metadata: MetadataFactory = (ports: ExecutionPersistence) => {
		// Under row-level security the lookups that identify a request share one transaction.
		const shared = rls ? createIdentifierLookups(ports.database, ports.policy) : undefined;

		const reading = shared ? { database: ports.database, policy: shared.policy } : ports;

		const sessions = authConfig.cookie ? session(reading) : undefined;

		// An API token or a signed session cookie is looked up and writes only its last use. Any
		// other credential may write a one-time proof, which commits on its own, or is refused or
		// verified without a lookup, which needs no transaction.
		const identifiesTogether = (request: Request) => {
			if (!request.headers.has('authorization')) {
				return Boolean(sessions?.store.sessionIdFromRequest(request));
			}

			return authConfig.token && readBearerToken(request, tokenScheme) !== null;
		};

		const auth = createPersistentAuthManager(
			store.directory(reading),
			{
				...snapshot,
				...(workspace && authConfig.token
					? { credentialCeiling: workspace.credentialCeiling }
					: {}),
				authEvents: events,
				tokenPepper: config.tokenPepper,
				credentialAdmission,
				mfaSecrets,
				mechanisms: config.basicEnabled ? [...authConfig.guards, 'basic'] : authConfig.guards,
				...(sessions ? { sessionGuard: sessions } : {}),
			},
			(id, write) => withAuthIdentifier(ports, id, write),
		);

		const lookups: MetadataPorts = {
			authenticate: (request) => auth.authenticate(request),
			admitWorkspaceCredential: (request, tenantId, source) => {
				const scope =
					source === 'session' ? sessions?.store.sessionScopeFromRequest(request) : undefined;

				return scope
					? scope.expiresAt > Date.now() &&
							Boolean(config.enterpriseSession(request, tenantId, scope.value))
					: !config.enterpriseSsoRequired(tenantId);
			},
			...(workspace
				? workspaceMetadata(reading, workspace.abilities)
				: { workspaceAbilities: () => [], memberships: async () => Object.freeze([]) }),
			tenant: authConfig.tenantTable
				? (snapshot.resolveTenant ?? ((id) => resolveTenant(ports.database, id)))
				: async (id) => ({ id, slug: 'default' }),
			...(shared
				? {
						identify: <T>(request: Request, read: () => Promise<T>) =>
							identifiesTogether(request) ? shared.together(read) : read(),
					}
				: {}),
		};

		return lookups;
	};

	const intendedUrl = intendedUrlCookieOptionsFromEnvironment(env);

	const csrf = authConfig.cookie ? csrfTokenOptionsFromEnvironment(env) : undefined;

	const oidcProviders = new Map<string, OidcProvider>();

	const oidc: OidcCapability['oidc'] = (request, workspaceId) => {
		const selected = config.enterpriseConnection(request, workspaceId, 'oidc');

		if (!selected) {
			return undefined;
		}

		let provider = oidcProviders.get(selected.sessionScope);

		if (!provider) {
			provider = new OidcProvider({ name: 'oidc', ...selected.options });
			oidcProviders.set(selected.sessionScope, provider);
		}

		return { provider, stateOptions: selected.stateOptions };
	};

	const saml: SamlCapability['saml'] = (request, ports) => {
		const selected = config.enterpriseConnection(request, ports.established.tenant.id, 'saml');

		if (!selected) {
			return undefined;
		}

		return {
			provider: createSamlServiceProvider({
				...selected.options,
				replayStore: createSqlSamlAssertionReplayStore(ports.database),
				requestCache: createSqlSamlRequestCache(ports.database),
			}),
			stateOptions: selected.stateOptions,
		};
	};

	const workflows = createAccountFlows({
		config,
		events,
		mail,
		dispatchPasswordReset,
		runInTenant,
		workspaceOrigin: options.workspaceOrigin ?? createWorkspaceOrigin(config.appUrl),
		credentialAdmission,
		mfaSecrets,
		accounts: store,
		definition: accounts,
		roleAbilities: snapshot.roleAbilities,
		intendedUrl,
		csrf,
		tokenTenant: authConfig.token && authConfig.tenantTable,
		...(workspace ? { workspace } : {}),
		...(authConfig.cookie ? { session } : {}),
		...(authConfig.oidc
			? {
					oidcLogout: (request, workspaceId) =>
						oidc(request, workspaceId)?.provider.endSessionUrl(),
				}
			: {}),
		...(authConfig.cookie && accounts.schema.mfa
			? { pendingMfa: createPendingMfaProof(options, sessionSecret) }
			: {}),
	});

	const capabilities = {
		...(csrf ? { session, csrf } : {}),
		...(authConfig.serverViews ? { flash: flashSessionOptionsFromEnvironment(env) } : {}),
		...(workspace ? { workspace } : {}),
		...(authConfig.oidc ? { oidc } : {}),
		...(authConfig.scim
			? {
					scim: createScimHandler({
						enabled: config.scimEnabled,
						appUrl: config.appUrl,
						accounts: store,
						definition: accounts,
						events,
					}),
				}
			: {}),
		...(authConfig.saml ? { saml } : {}),
	};

	return Object.freeze({
		config,
		events,
		roleAbilities: snapshot.roleAbilities,
		/** Every ability some request can hold. No workspace request carries the platform admin's. */
		grantedAbilities: Object.freeze(
			workspace
				? workspace.credentialCeiling()
				: [...snapshot.abilities.admin, ...snapshot.abilities.member],
		),
		metadata: Object.freeze(Object.assign(metadata, { standardCredentials: true as const })),
		intendedUrl,
		mfaSecrets,
		credentialAdmission,
		mail,
		dispatchPasswordReset,
		accounts: store,
		workflows,
		...capabilities,
	});
}

export {
	enterpriseFailureResponse,
	enterpriseIdentityBinding,
	recordEnterpriseFailure,
} from './enterpriseIdentity';

export type {
	AccountFlows,
	AccountPrincipal,
	AccountRequestPorts,
	PasswordLoginDenial,
	SsoLoginOutcome,
} from './accountFlows';

export {
	defineAccountDirectory,
	type AccountRecord,
	type AccountPersistence,
} from './accountDirectory';

function capabilityFlags(
	config: Partial<Record<SwitchableCapability, boolean>> & { readonly token: boolean },
	accounts: AccountDirectoryDefinition,
): AccountCapabilityFlags {
	return Object.freeze({
		token: config.token,
		mfa: accounts.schema.mfa,
		passkeys: accounts.schema.passkeys,
		encryptEmail: accounts.encryptEmail,
		registration: config.registration === true,
		github: config.github === true,
		oidc: config.oidc === true,
		saml: config.saml === true,
		scim: config.scim === true,
	});
}

/** One binding owns both the guard choice and the services used by HTTP and account commands. */
export function accountProvider<const C extends SwitchedConfig>(
	accounts: AccountDirectoryDefinition,
	configuration: C,
): Readonly<{
	accounts: AccountDirectoryDefinition;
	token: ServiceToken<AccountServices<C>>;
	session: boolean;
	signedUrls: boolean;
	capabilities:
		| AccountCapabilityFlags
		| ((environment: Readonly<Record<string, string | undefined>>) => AccountCapabilityFlags);
	create: (options: AccountServicesOptions) => AccountServices<C>;
}> {
	const grants = configuration.workspaceGrants;

	const config = Object.freeze({
		...configuration,
		guards: Object.freeze([...configuration.guards]),
		workspaceGrants:
			grants &&
			Object.freeze({
				owner: Object.freeze([...grants.owner]),
				admin: Object.freeze([...grants.admin]),
				member: Object.freeze([...grants.member]),
			}),
	});

	return Object.freeze({
		accounts,
		token: createServiceToken<AccountServices<C>>('auth.services'),
		session: config.cookie,
		signedUrls: config.signedUrls,
		capabilities: SWITCHABLE.some((key) => typeof config[key] === 'function')
			? (environment: Readonly<Record<string, string | undefined>>) =>
					capabilityFlags(resolveSwitches(config, environment), accounts)
			: capabilityFlags(resolveSwitches(config, {}), accounts),
		create: (options: AccountServicesOptions) =>
			createAccountServices<C>(options, config, accounts),
	});
}
