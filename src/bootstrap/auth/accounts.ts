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
import { resolveWorkspace } from '#core/workspace/resolveWorkspace';
import { createIdentifierLookups } from '#core/workspace/scopedDatabasePolicy';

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
import {
	type CapabilitySwitch,
	checkAuthSelection,
	resolveSwitches,
	SWITCHABLE,
	type SwitchableCapability,
} from './authSelection';
import type { AccountMailDispatcher, WorkspaceRunner } from './mailDispatcher';
import { createMetadataAuthManager, type MetadataAuthOptions } from './metadataAuthManager';
import {
	type AuthRuntimeFeatures,
	type AuthRuntimeOptions,
	createAuthRuntimeConfig,
} from './runtimeConfig';
import { createScimHandler } from './scim';

export type AccountServicesOptions = Omit<
	MetadataAuthOptions,
	'apiTokens' | 'basic' | 'sessionGuard' | 'mfaSecrets'
> & {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly sessionSecret?: string;
	readonly signatureSecret?: string;
	readonly resolveWorkspace?: MetadataPorts['workspace'];
	readonly oauthStateSecret?: string;
	readonly passwordConfirmation?: PasswordConfirmWriteOptions;
	/** The application's mail sender: account mail goes through the application's driver. */
	readonly mail: MailSender;
	/** Sends account mail that no request waits for. */
	readonly dispatchAccountMail: AccountMailDispatcher;
	/** Runs account work in a workspace once the request's transaction has ended. */
	readonly runInWorkspace: WorkspaceRunner;
	/** Where the account mails of a workspace lead; without it APP_URL serves workspace 1. */
	readonly workspaceOrigin?: WorkspaceOrigin;
	/** The modules' workspace grants, added to the configuration's `workspaceGrants`. */
	readonly moduleWorkspaceGrants?: ModuleWorkspaceGrants;
	/** The abilities of the framework's features that are on, for workspace managers. */
	readonly managerAbilities?: readonly string[];
	/** The modules' platform `admin` grants, refused under row-level security, where they reach no one. */
	readonly moduleAdminGrants?: ModuleAdminGrants;
	/** Set on boots that serve no HTTP: a provider with missing settings is left unconnected. */
	readonly deferProviderSettings?: boolean;
};

type AccountGuard = 'api' | 'session';

/** The capabilities `defineAuth` switches. */
type AuthFeatureSelection = Pick<AuthRuntimeFeatures, 'emailVerification' | 'links'> &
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

/** Refuses a misspelled key, which a generic constraint alone accepts. */
type KnownKeys<F> = string extends keyof F
	? unknown
	: Record<Exclude<keyof F, keyof AuthFeatureSelection>, never>;

/** Select the guards and account capabilities once. `guards` defaults to the session guard. */
export function defineAuth<const F extends AuthFeatureSelection>(
	config: F & KnownKeys<F>,
): Readonly<
	F & {
		readonly guards: readonly AccountGuard[];
		readonly cookie: boolean;
		readonly token: boolean;
	}
>;

export function defineAuth(config: AuthFeatureSelection) {
	const guards = checkAuthSelection(config);

	if (config.passkeys && (config.mfa === false || config.emailVerification === false)) {
		throw bootRefusal('defineAuth: "passkeys" needs "mfa" and "emailVerification".');
	}

	if ((config.github || config.oidc || config.saml) && !guards.includes('session')) {
		throw bootRefusal('defineAuth: "github", "oidc" and "saml" sign-in need the "session" guard.');
	}

	if (guards.length === 0) {
		throw bootRefusal('defineAuth: accounts need a users "model" and a guard in "guards".');
	}

	return Object.freeze({
		...config,
		guards,
		cookie: guards.includes('session'),
		token: guards.includes('api'),
	});
}

export type AccountRuntime = ReturnType<typeof createAuthRuntimeConfig>;

export type AccountConfig = AuthRuntimeFeatures & {
	readonly guards: readonly AccountGuard[];
	readonly workspaceGrants?: WorkspaceGrants;
	readonly workspaces: boolean;
	readonly serverViews: boolean;
	readonly passwordConfirmFallbackPath?: string;
};

/** An account configuration before a boot has decided its switches. */
export type SwitchedConfig = Omit<AccountConfig, SwitchableCapability> &
	Partial<Record<SwitchableCapability, CapabilitySwitch>>;

type StateOptions = AccountRuntime['oauth'];

/** The account services of an application; an optional one exists when its capability is on. */
export interface AccountServices {
	readonly config: AccountRuntime;
	readonly events: AuthEvents;
	readonly roleAbilities: (role: string) => string[];
	/** Every ability some request can hold. No workspace request carries the platform admin's. */
	readonly grantedAbilities: readonly string[];
	readonly metadata: MetadataFactory;
	readonly intendedUrl: ReturnType<typeof intendedUrlCookieOptionsFromEnvironment>;
	readonly mfaSecrets: ReturnType<typeof createMfaSecretCodec>;
	readonly credentialAdmission: NonNullable<AccountServicesOptions['credentialAdmission']>;
	readonly mail: MailSender;
	readonly dispatchAccountMail: AccountMailDispatcher;
	/** Account email storage, the account directory and locked reads, bound to this application. */
	readonly accounts: AccountStore;
	/** The account workflows the generated controllers map to responses. */
	readonly workflows: AccountFlows;
	/** With the session guard. */
	readonly csrf?: ReturnType<typeof csrfTokenOptionsFromEnvironment>;
	/** The cookie session manager of these ports, with the session guard. */
	readonly session?: (ports: AccountPersistence) => CookieSessionAuthManager;
	/** In an application with pages. */
	readonly flash?: FlashSessionOptions;
	/** Under row-level security. */
	readonly workspace?: ReturnType<typeof createWorkspacePolicy>;
	readonly oidc?: (
		request: Request,
		workspaceId: number,
	) => { readonly provider: OidcProvider; readonly stateOptions: StateOptions } | undefined;
	/** The selected SAML service provider, with the replay and request stores of these ports. */
	readonly saml?: (
		request: Request,
		ports: AccountRequestPorts,
	) =>
		| {
				readonly provider: ReturnType<typeof createSamlServiceProvider>;
				readonly stateOptions: StateOptions;
		  }
		| undefined;
	readonly scim?: ReturnType<typeof createScimHandler>;
}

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

/** What the settings of one environment decide; refuses those that a start refuses. */
function resolveAccountSettings(
	options: AuthRuntimeOptions,
	selection: SwitchedConfig,
	accounts: AccountDirectoryDefinition,
) {
	const authConfig: AccountConfig = resolveSwitches(selection, options.environment);

	const config: AccountRuntime = createAuthRuntimeConfig(options, authConfig);

	const mfaSecrets = createMfaSecretCodec(options.environment, { required: accounts.schema.mfa });

	// One keyring and one token pepper for every account read and write; refuses encryption
	// without a keyring and a store without a pepper.
	const store = accounts.bindAccounts(options.environment, config.tokenPepper);

	return { authConfig, config, mfaSecrets, store };
}

export function createAccountServices(
	options: AccountServicesOptions,
	selection: SwitchedConfig,
	accounts: AccountDirectoryDefinition,
): AccountServices {
	const { authConfig, config, mfaSecrets, store } = resolveAccountSettings(
		options,
		selection,
		accounts,
	);

	const { withAuthIdentifier, workspaces } = accounts;

	if (!workspaces && authConfig.workspaceGrants) {
		throw new TypeError(
			'`workspaceGrants` adds abilities to workspace roles, which an application without workspaces does not have. Remove it from the auth configuration.',
		);
	}

	// Under row-level security every signed-in identity answers to its workspace membership.
	// `workspaceGrants` only adds abilities to the roles.
	const declared = workspaces ? (authConfig.workspaceGrants ?? NO_EXTRA_GRANTS) : undefined;

	// A module's platform admin grant reaches no workspace request; it is refused there.
	refuseModuleAdminGrants(declared, options.moduleAdminGrants);

	// The modules' workspace grants join the application's; a shared ability is refused.
	const workspaceGrants = withModuleWorkspaceGrants(declared, options.moduleWorkspaceGrants);

	const { mail, dispatchAccountMail, runInWorkspace } = options;

	if (typeof mail?.send !== 'function') {
		throw new TypeError('Account services require the application mail sender.');
	}

	if (typeof dispatchAccountMail !== 'function') {
		throw new TypeError('Account services require account mail dispatch.');
	}

	if (typeof runInWorkspace !== 'function') {
		throw new TypeError('Account services require a workspace runner.');
	}

	const env = Object.freeze({ ...options.environment });

	const events = options.authEvents ?? new AuthEvents();

	const snapshot = Object.freeze({
		...options,
		abilities: Object.freeze({
			admin: Object.freeze([...options.abilities.admin]),
			member: Object.freeze([...options.abilities.member]),
		}),
	});

	const workspace = workspaceGrants
		? createWorkspacePolicy(
				snapshot.roleAbilities('member'),
				workspaceGrants,
				options.managerAbilities,
			)
		: undefined;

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
			workspaces,
			cookieName: config.sessionCookie.cookieName,
			maxAgeSeconds: config.sessionCookie.maxAgeSeconds,
			mapUser: (user) => ({
				id: user.id,
				// The session reads the row with SQL, so the address is in its stored form, and a
				// row without a name falls back to it.
				name:
					user.name === user.email ? store.revealEmail(user.email) : store.revealName(user.name),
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
		const shared = workspaces ? createIdentifierLookups(ports.database, ports.policy) : undefined;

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

		const auth = createMetadataAuthManager(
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
				apiTokens: authConfig.token,
				basic: config.basicEnabled,
				sessionGuard: sessions,
			},
			(id, write) => withAuthIdentifier(ports, id, write),
		);

		const lookups: MetadataPorts = {
			authenticate: (request) => auth.authenticate(request),
			admitWorkspaceCredential: (request, workspaceId, source) => {
				const scope =
					source === 'session' ? sessions?.store.sessionScopeFromRequest(request) : undefined;

				return scope
					? scope.expiresAt > Date.now() &&
							Boolean(config.enterpriseSession(request, workspaceId, scope.value))
					: !config.enterpriseSsoRequired(workspaceId);
			},
			...(workspace
				? workspaceMetadata(reading, workspace.abilities)
				: { workspaceAbilities: () => [], memberships: async () => Object.freeze([]) }),
			workspace: authConfig.workspaces
				? (snapshot.resolveWorkspace ?? ((id) => resolveWorkspace(ports.database, id)))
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

	const oidc: NonNullable<AccountServices['oidc']> = (request, workspaceId) => {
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

	const saml: NonNullable<AccountServices['saml']> = (request, ports) => {
		const selected = config.enterpriseConnection(request, ports.established.workspace.id, 'saml');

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
		dispatchAccountMail,
		runInWorkspace,
		workspaceOrigin: options.workspaceOrigin ?? createWorkspaceOrigin(config.appUrl),
		credentialAdmission,
		mfaSecrets,
		accounts: store,
		definition: accounts,
		roleAbilities: snapshot.roleAbilities,
		intendedUrl,
		csrf,
		tokenWorkspace: authConfig.token && authConfig.workspaces,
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

	return Object.freeze({
		config,
		events,
		roleAbilities: snapshot.roleAbilities,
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
		dispatchAccountMail,
		accounts: store,
		workflows,
		...(csrf ? { session, csrf } : {}),
		...(authConfig.serverViews ? { flash: flashSessionOptionsFromEnvironment(env) } : {}),
		...(workspace ? { workspace } : {}),
		...(authConfig.oidc ? { oidc } : {}),
		...(authConfig.scim
			? {
					scim: createScimHandler({
						appUrl: config.appUrl,
						accounts: store,
						definition: accounts,
						events,
					}),
				}
			: {}),
		...(authConfig.saml ? { saml } : {}),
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
export function accountProvider(
	accounts: AccountDirectoryDefinition,
	configuration: SwitchedConfig,
): Readonly<{
	accounts: AccountDirectoryDefinition;
	token: ServiceToken<AccountServices>;
	session: boolean;
	capabilities:
		| AccountCapabilityFlags
		| ((environment: Readonly<Record<string, string | undefined>>) => AccountCapabilityFlags);
	create: (options: AccountServicesOptions) => AccountServices;
	checkSettings: (options: AuthRuntimeOptions) => void;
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
		token: createServiceToken<AccountServices>('auth.services'),
		session: config.cookie,
		capabilities: SWITCHABLE.some((key) => typeof config[key] === 'function')
			? (environment: Readonly<Record<string, string | undefined>>) =>
					capabilityFlags(resolveSwitches(config, environment), accounts)
			: capabilityFlags(resolveSwitches(config, {}), accounts),
		create: (options) => createAccountServices(options, config, accounts),
		checkSettings: (options) => void resolveAccountSettings(options, config, accounts),
	});
}
