/** Who can sign in to one boot of an application, and what they may do. */

import { ADMIN_ABILITIES, MEMBER_ABILITIES } from '#core/auth/abilityCatalog';
import { type AnyServiceToken, createServiceToken } from '#core/contracts/token';
import type { DatabaseDefinition } from '#core/database/bindings';
import type { MailSender } from '#core/mail/mailer';
import type { FrontendMode } from '#core/runtime/frontendMode';
import type { AuthEvents } from '#core/security/securityEvents';

import type { IdentityLinking } from '../auth/accountCreation';
import type { AccountDirectoryDefinition } from '../auth/accountDirectory';
import type { AccountCapabilityFlags, AccountServicesOptions } from '../auth/accounts';
import type { AccountMailDispatcher, WorkspaceRunner } from '../auth/mailDispatcher';
import type { AuthRuntimeOptions } from '../auth/runtimeConfig';
import type { AppDependencies, AppModule } from '../contracts';
import type { HttpKernel } from '../httpKernel';
import { composeModuleAbilities, withModuleAbilities } from '../moduleComposition';
import type { HttpPersistenceOptions } from '../persistenceContracts';
import type { RouteSource } from '../routeCompiler';
import type { WorkspaceOrigin } from '../workspaceOrigin';

import type { BootDefinition } from './resolvedDefinition';

/** The account services as the rest of a boot reads them. */
export interface ApplicationAuthServices {
	readonly metadata: HttpPersistenceOptions['metadata'];
	/** Every ability a role can hold, where the account services can list them. */
	readonly grantedAbilities?: readonly string[];
	readonly config: {
		readonly enterpriseLinkTarget?: IdentityLinking['target'];
		readonly signatureSecret: string;
		readonly sessionEnabled?: boolean;
		readonly tokenEnabled?: boolean;
		readonly basicEnabled?: boolean;
		readonly sessionCookie: { readonly cookieName: string; readonly production: boolean };
		readonly scimWorkspaceForToken?: (token: string) => number | null;
		/** `false` when accounts need no verified address. */
		readonly emailVerification?: boolean;
		readonly passwordConfirmation: NonNullable<HttpPersistenceOptions['passwordConfirmation']>;
	};
}

/** What the accounts of a definition give each of its boots. */
export interface ApplicationAccounts {
	/** Names the services in the application's container. */
	readonly token: AnyServiceToken;
	readonly create: (options: AccountServicesOptions) => ApplicationAuthServices;
	/** Refuses the settings that `create` refuses, without creating anything. */
	readonly checkSettings?: (options: AuthRuntimeOptions) => void;
	/** False without cookie support, for an API without browser sessions. */
	readonly session?: boolean;
	/** HTTP Authorization scheme for opaque API tokens; defaults to Bearer. */
	readonly apiTokenScheme?: string;
	/** The account directory of the users table, which the account commands work on. */
	readonly accounts?: AccountDirectoryDefinition;
	/**
	 * `accountCommands` can provision the first administrator, who must complete both email
	 * verification and MFA.
	 */
	readonly initialAdmin?: boolean;
	/** What the services turn on: preflight requires each capability's settings. */
	readonly capabilities?:
		| AccountCapabilityFlags
		| ((environment: Readonly<Record<string, string | undefined>>) => AccountCapabilityFlags);
	/** The account models join those the application declares. */
	readonly models?: (
		declared: NonNullable<DatabaseDefinition['models']>,
	) => NonNullable<DatabaseDefinition['models']>;
	/** The framework's account routes. */
	readonly routes?: (
		dependencies: AppDependencies,
		options: {
			readonly kernel: HttpKernel;
			readonly frontend: FrontendMode;
			readonly root: string;
		},
	) => readonly RouteSource[];
}

const metadata: ApplicationAuthServices['metadata'] = Object.freeze(
	Object.assign(
		() => ({
			authenticate: async () =>
				Object.freeze({ status: 'absent' as const, user: null, credentialSource: null }),
			workspaceAbilities: () => [],
			memberships: async () => Object.freeze([]),
			workspace: async () => null,
		}),
		// Nothing to read: a request without credential headers opens no persistence for it.
		{ standardCredentials: true as const },
	),
);

/** The auth of an application without `auth`: nobody signs in, so every visitor is anonymous. */
export const NO_AUTH = Object.freeze<ApplicationAccounts>({
	token: createServiceToken<ApplicationAuthServices>('application.no-auth'),
	session: false,
	create: ({ environment, production }) => ({
		metadata,
		config: {
			signatureSecret: environment.SIGNED_URL_SECRET?.trim() ?? '',
			sessionEnabled: false,
			tokenEnabled: false,
			basicEnabled: false,
			sessionCookie: { cookieName: 'strata_session', production: production === true },
			// Read only for password-confirm routes, which boot refuses here.
			passwordConfirmation: { secret: '', cookieName: 'password_confirm', ttlSeconds: 0 },
		},
	}),
});

/** What one environment gives the account services. */
export function accountSettingsOptions(
	definition: Pick<BootDefinition, 'accounts'>,
	env: Readonly<Record<string, string | undefined>>,
	production: boolean,
): AuthRuntimeOptions {
	const secret = env.SESSION_SECRET?.trim() ?? '';

	return {
		environment: env,
		production,
		apiTokenScheme: definition.accounts.apiTokenScheme,
		sessionSecret: secret,
		signatureSecret:
			env.SIGNED_URL_SECRET?.trim() || secret || env.OAUTH_STATE_SECRET?.trim() || '',
	};
}

export function createBootAuth(
	definition: Pick<BootDefinition, 'accounts' | 'workspaces' | 'webhooks'>,
	{
		resourceAbilities,
		modules,
		env,
		production,
		deferProviderSettings,
		authEvents,
		credentialAdmission,
		resolveWorkspace,
		dispatchAccountMail,
		runInWorkspace,
		mail,
		workspaceOrigin,
	}: {
		/** The token abilities of the application's own `resource()` routes. */
		resourceAbilities: readonly string[];
		deferProviderSettings?: boolean;
		modules: readonly AppModule[];
		mail: MailSender;
		env: Readonly<Record<string, string | undefined>>;
		production: boolean;
		authEvents: AuthEvents;
		credentialAdmission: NonNullable<AccountServicesOptions['credentialAdmission']>;
		resolveWorkspace: AccountServicesOptions['resolveWorkspace'];
		dispatchAccountMail: AccountMailDispatcher;
		runInWorkspace: WorkspaceRunner;
		workspaceOrigin: WorkspaceOrigin;
	},
): ApplicationAuthServices {
	// Module grants join the framework's; an ability granted twice is refused here, and the
	// account services refuse a workspace grant the application's workspace grants also hold.
	const grants = composeModuleAbilities(modules, definition.workspaces, resourceAbilities);

	const abilities = Object.freeze({
		admin: Object.freeze([...ADMIN_ABILITIES, ...grants.member, ...grants.admin]),
		member: Object.freeze([...MEMBER_ABILITIES, ...grants.member]),
		resolveForRole: withModuleAbilities(grants),
	});

	return definition.accounts.create({
		...accountSettingsOptions(definition, env, production),
		authEvents,
		credentialAdmission,
		resolveWorkspace,
		dispatchAccountMail,
		runInWorkspace,
		mail,
		workspaceOrigin,
		deferProviderSettings,
		allowDevHeaders: !production && env.AUTH_DEV_HEADERS === 'true',
		abilities,
		roleAbilities: abilities.resolveForRole,
		moduleWorkspaceGrants: grants.workspace,
		// An API token names the webhook ability it is for.
		managerAbilities: definition.webhooks ? ['webhooks:read', 'webhooks:write'] : [],
		moduleAdminGrants: grants.adminByModule,
	});
}
