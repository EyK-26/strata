import type { AuthUser } from '#core/auth/authContext';
import type { IntendedUrlCookieOptions } from '#core/auth/intendedUrlCookie';
import { hasFreshPasswordConfirmation } from '#core/auth/passwordConfirmCookie';
import type { MfaSecretCodec } from '#core/crypto/mfaSecret';
import type { CsrfTokenOptions } from '#core/http/csrfToken';
import type { CredentialAdmission } from '#core/http/throttleMiddleware';
import type { MailSender } from '#core/mail/mailer';
import type { AuthEvents } from '#core/security/securityEvents';

import type { createWorkspacePolicy } from '../membershipService';
import type { BusinessRequestPorts } from '../persistenceContracts';
import type { CookieSessionAuthManager } from '../web/session';
import type { WorkspaceOrigin } from '../workspaceOrigin';

import { createAccountAccess } from './accountAccess';
import { createAccountCredentials } from './accountCredentials';
import type { AccountDirectoryDefinition, AccountStore } from './accountDirectory';
import { createAccountInvitations } from './accountInvitations';
import { createAccountMail } from './accountMail';
import { createAccountProfile } from './accountProfile';
import type { AccountMailDispatcher, TenantRunner } from './accountWorkflows';
import { createBrowserSessions } from './browserSessions';
import { createFederatedSignIn } from './federatedSignIn';
import { createMfaEnrollment } from './mfaEnrollment';
import { createPasswordSignIn } from './passwordSignIn';
import type { createAuthRuntimeConfig } from './runtimeConfig';

/** Request ports of an account workflow: the selected database, its policy and the tenant. */
export type AccountRequestPorts = Pick<BusinessRequestPorts, 'database' | 'policy' | 'established'>;

/** The signed pending-MFA proof between the password and the second-factor step. */
export interface PendingMfaProof {
	setCookie(userId: number, authVersion: number, scope?: string): string;
	clearCookie(): string;
	read(request: Request): { userId: number; authVersion: number; scope?: string } | null;
}

/** What the workflows are built from; `createAccountServices` assembles it. */
export interface AccountFlowContext {
	readonly workspaceOrigin: WorkspaceOrigin;
	readonly config: ReturnType<typeof createAuthRuntimeConfig>;
	readonly events: AuthEvents;
	readonly mail: MailSender;
	readonly dispatchAccountMail: AccountMailDispatcher;
	readonly runInTenant: TenantRunner;
	readonly credentialAdmission: CredentialAdmission;
	readonly mfaSecrets: MfaSecretCodec;
	readonly accounts: AccountStore;
	readonly definition: AccountDirectoryDefinition;
	readonly roleAbilities: (role: string) => string[];
	readonly intendedUrl: IntendedUrlCookieOptions;
	readonly csrf?: CsrfTokenOptions;
	readonly tokenTenant: boolean;
	readonly workspace?: ReturnType<typeof createWorkspacePolicy>;
	readonly session?: (ports: AccountRequestPorts) => CookieSessionAuthManager;
	readonly pendingMfa?: PendingMfaProof;
	readonly oidcLogout?: (
		request: Request,
		workspaceId: number,
	) => Promise<string | undefined> | undefined;
}

/** The outcome of a login an identity provider vouched for. */
export type SsoLoginOutcome =
	| { readonly status: 'not-provisioned' }
	| { readonly status: 'unavailable' }
	| { readonly status: 'denied' }
	| { readonly status: 'challenge'; readonly response: Response }
	| { readonly status: 'signed-in'; readonly response: Response };

/** The throttle refused the attempt; return its response unchanged. */
export type Refused = { readonly status: 'refused'; readonly response: Response };

/** A refused password login: the error is the one the JSON responses report. */
export type PasswordLoginDenial = {
	readonly status: 'denied';
	readonly error: 'invalid_credentials' | 'mfa_required' | 'mfa_invalid' | 'account_inactive';
};

/** An account identity as the request authenticated it. */
export type AccountPrincipal = Pick<AuthUser, 'id' | 'authVersion' | 'tokenId'>;

type Mechanism = 'password' | 'mfa' | 'passkey' | 'saml' | 'github' | 'oidc';

export type AccountSettings<K extends keyof AccountFlowContext['config']> = {
	readonly config: Pick<AccountFlowContext['config'], K>;
};

export type AccountQueries<K extends keyof AccountStore> = {
	readonly accounts: Pick<AccountStore, K>;
};

/**
 * The account workflows every generated controller maps to JSON or to a browser response.
 * Each one owns its transactions, account locks, throttle refunds and security events, so the
 * controllers translate input and outcomes only.
 */
export function createAccountFlows(context: AccountFlowContext) {
	const { config, accounts, events } = context;

	const identity = createAccountAccess({
		credentialAdmission: context.credentialAdmission,
		events,
		mfaSecrets: context.mfaSecrets,
		accounts,
		config,
	});

	const sessions = createBrowserSessions({
		csrf: context.csrf,
		intendedUrl: context.intendedUrl,
		oidcLogout: context.oidcLogout,
		pendingMfa: context.pendingMfa,
		session: context.session,
		config,
	});

	const tokens = createAccountCredentials(
		{
			roleAbilities: context.roleAbilities,
			session: context.session,
			tokenTenant: context.tokenTenant,
			workspace: context.workspace,
			accounts,
			config,
		},
		context.definition.models,
		identity,
	);

	const mail = createAccountMail(
		{
			credentialAdmission: context.credentialAdmission,
			dispatchAccountMail: context.dispatchAccountMail,
			events,
			mail: context.mail,
			workspace: context.workspace,
			workspaceOrigin: context.workspaceOrigin,
			accounts,
			config,
		},
		context.definition.models,
		context.definition.schema,
		identity,
	);

	const password = createPasswordSignIn(
		{ events, pendingMfa: context.pendingMfa, accounts, config },
		identity,
		sessions,
		tokens,
	);

	const sso = createFederatedSignIn(
		{ events, pendingMfa: context.pendingMfa, workspace: context.workspace, accounts, config },
		context.definition.models,
		context.definition.schema,
		identity,
		sessions,
	);

	const mfa = createMfaEnrollment(
		{ mfaSecrets: context.mfaSecrets, session: context.session, accounts, config },
		context.definition.models,
		identity,
		sessions,
		tokens,
	);

	const invitations = createAccountInvitations(
		{
			mail: context.mail,
			runInTenant: context.runInTenant,
			workspace: context.workspace,
			workspaceOrigin: context.workspaceOrigin,
			accounts,
			config,
		},
		context.definition.models,
		context.definition.schema,
		identity,
		sessions,
	);

	const profile = createAccountProfile(
		{
			credentialAdmission: context.credentialAdmission,
			dispatchAccountMail: context.dispatchAccountMail,
			mail: context.mail,
			workspace: context.workspace,
			accounts,
			config,
		},
		context.definition.models,
		context.definition.schema,
		identity,
		tokens,
		mail,
	);

	const {
		withAccount,
		withPasswordAccount,
		authenticatePassword,
		checkSecondFactor,
		persistSecondFactor,
		recordAuthRefusal,
		recordSuccess,
	} = identity;

	const { tokenGrants, createApiToken } = tokens;

	const { startSession, rotateBrowserCsrf } = sessions;

	const flows = {
		...sessions.methods,
		...tokens.methods,
		...mail.methods,
		...password,
		...sso,
		...mfa,
		...profile,
		...invitations,
		/** Attach a fresh CSRF cookie to the response completing a cookie session transition. */
		rotateBrowserCsrf,

		// Building blocks for application credential flows such as passkeys.
		withAccount,
		withPasswordAccount,
		authenticatePassword,
		hasFreshConfirmation: (request: Request, user: AccountPrincipal) =>
			context.session !== undefined &&
			hasFreshPasswordConfirmation(request, user.id, user.authVersion, config.passwordConfirmation),
		checkSecondFactor,
		persistSecondFactor,
		tokenGrants,
		createApiToken,
		startSession,
		recordAuthRefusal,
		recordSuccess: (
			ports: AccountRequestPorts,
			action: Parameters<AuthEvents['record']>[0],
			mechanism: Mechanism,
		) => recordSuccess(ports, action, mechanism),
	};

	return Object.freeze(flows);
}

export type AccountFlows = ReturnType<typeof createAccountFlows>;
