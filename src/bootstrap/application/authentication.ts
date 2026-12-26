import {
	ADMIN_ABILITIES,
	MEMBER_ABILITIES,
	resolveAbilitiesForRole,
} from '#core/auth/abilityCatalog';
import type { MailSender } from '#core/mail/mailer';
import type { AuthEvents } from '#core/security/securityEvents';

import type { PasswordResetDispatcher, TenantRunner } from '../auth/accountWorkflows';
import type { AppModule } from '../contracts';
import { composeModuleAbilities, withModuleAbilities } from '../moduleComposition';
import type { WorkspaceOrigin } from '../workspaceOrigin';

import type {
	AppDefinition,
	ApplicationAuthOptions,
	ApplicationAuthServices,
	BootstrapOptions,
} from './compose';

export function createBootAuth<A extends ApplicationAuthServices>(
	definition: Pick<AppDefinition<A>, 'auth' | 'tenancy' | 'webhooks'> & {
		readonly resourceAbilities?: readonly string[];
	},
	{
		modules,
		env,
		production,
		deferProviderSettings,
		authEvents,
		credentialAdmission,
		resolveTenant,
		dispatchPasswordReset,
		runInTenant,
		mail,
		workspaceOrigin,
	}: {
		deferProviderSettings?: boolean;
		modules: readonly AppModule[];
		mail: MailSender;
		env: NonNullable<BootstrapOptions['environment']>;
		production: boolean;
		authEvents: AuthEvents;
		credentialAdmission: NonNullable<ApplicationAuthOptions['credentialAdmission']>;
		resolveTenant: ApplicationAuthOptions['resolveTenant'];
		dispatchPasswordReset: PasswordResetDispatcher;
		runInTenant: TenantRunner;
		workspaceOrigin: WorkspaceOrigin;
	},
): A {
	const secret = env.SESSION_SECRET?.trim() ?? '';

	const roleAbilities = definition.auth.roleAbilities ?? resolveAbilitiesForRole;

	// Module grants join the application's; an ability granted twice is refused here, and the
	// account services refuse a workspace grant the application's workspace grants also hold.
	const grants = composeModuleAbilities(
		modules,
		roleAbilities,
		definition.tenancy,
		definition.resourceAbilities,
	);

	const abilities = Object.freeze({
		admin: Object.freeze([...ADMIN_ABILITIES, ...grants.member, ...grants.admin]),
		member: Object.freeze([...MEMBER_ABILITIES, ...grants.member]),
		resolveForRole: withModuleAbilities(roleAbilities, grants),
	});

	const auth = definition.auth.create({
		environment: env,
		authEvents,
		apiTokenScheme: definition.auth.apiTokenScheme,
		credentialAdmission,
		resolveTenant,
		dispatchPasswordReset,
		runInTenant,
		mail,
		workspaceOrigin,
		production,
		deferProviderSettings,
		allowDevHeaders: !production && env.AUTH_DEV_HEADERS === 'true',
		sessionSecret: secret,
		signatureSecret:
			env.SIGNED_URL_SECRET?.trim() || secret || env.OAUTH_STATE_SECRET?.trim() || '',
		abilities,
		roleAbilities: abilities.resolveForRole,
		moduleWorkspaceGrants: grants.workspace,
		// An API token names the webhook ability it is for.
		managerAbilities: definition.webhooks ? ['webhooks:read', 'webhooks:write'] : [],
		moduleAdminGrants: grants.adminByModule,
	});

	if (definition.auth.session === false && auth.config.sessionEnabled !== false) {
		throw new TypeError('Expected auth services without a session guard.');
	}

	return auth;
}
