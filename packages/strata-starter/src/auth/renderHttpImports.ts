import { renderAuthImports } from './renderImports.ts';
import type { AuthRenderingContext } from './renderingContext.ts';

/** Dependencies belong to the emitted module, not to the old aggregate auth module. */
export function renderAuthHttpImports(
	context: AuthRenderingContext,
	target: 'account' | 'api' | 'web',
): string {
	const { plan, cookie, mfa, verify, github, oidc, saml, jsonAccounts, jsonCookieAccounts } =
		context;

	const accountManagement = jsonCookieAccounts || plan.decisions.token;

	const apiMfa = accountManagement && mfa;

	const names = new Set<string>(['StarterAuthServices']);

	const add = (...values: string[]) => {
		for (const value of values) {
			names.add(value);
		}
	};

	if (target === 'account') {
		add(
			'prepareAccountMail',
			'deliverPasswordResetMail',
			'requestAccountMail',
			'recordAuthEventAfterCommit',
			'registerAccount',
			'completeAccountToken',
			'authenticatePasswordAccount',
			'withLoginAccount',
			'BusinessRequestPorts',
			'AccountPersistence',
			'SelectedSession',
			'isUniqueConstraintError',
			'hashPassword',
			'AUTH_ONE_TIME_PURPOSES',
			'consumeOneTimeToken',
			'generateOneTimeToken',
			'hashOneTimeToken',
			'revokeStoredUserSessions',
			'persistConsumedRecoveryHash',
			'persistAcceptedTotpStep',
			'absoluteTemporarySignedUrl',
			'createStarterAuthDirectory',
			'withAuthIdentifier',
			'runWithLockedAuthUser',
			'StarterAuthUserRecord',
			'User',
			'AuthOneTimeToken',
		);

		if (saml || github || oidc) {
			add('randomBytes', 'privateJsonResponse');
		}

		if (context.htmlAuth) {
			add('readIntendedUrl', 'clearIntendedUrlCookie');
		}

		if (mfa) {
			add('ConflictError', 'generateRecoveryCodes', 'hashRecoveryCode');
		}
	} else {
		if (target === 'web' || cookie || plan.decisions.jwt) {
			add('parseLoginCredentials');
		}

		if (target === 'web' || jsonAccounts) {
			add('parseRegisterCredentials', 'parseForgotPasswordEmail', 'hashPassword');
		}

		if (target === 'web') {
			add('parseFormBody', 'flashResponse', 'UnauthorizedError');

			if (mfa) {
				add(
					'verifyPassword',
					'completePasswordLogin',
					'createPasswordConfirmCookie',
					'sanitizeInternalPath',
					'buildOtpauthUrl',
					'generateTotpSecret',
					'findTotpStep',
					'isValidTotpEnrollmentSecret',
				);
			}

			if (verify) {
				add('assertValidSignature');
			}
		} else {
			add('parseJsonBody', 'privateJsonResponse', 'resolveCsrfTokenForRequest');

			if (cookie || plan.decisions.token) {
				add('parseCredentialManagement');
			}

			if (plan.decisions.token) {
				add('randomBytes', 'hashApiToken', 'ApiToken');
				add('parseTokenCredentials', 'grantTokenAbilities');
			}

			if (plan.decisions.jwt) {
				add('signJwt');
			}

			if (saml) {
				add('createSamlStateCookie', 'verifySamlState', 'clearSamlStateCookie');
			}

			if (github) {
				add(
					'GitHubOAuthProvider',
					'createOAuthState',
					'verifySignedOAuthStateValue',
					'clearOAuthPkceCookie',
					'readOAuthPkceCookie',
					'sealOAuthPkceCookie',
				);
			}

			if (oidc) {
				add(
					'createOAuthState',
					'verifySignedOAuthStateValue',
					'clearOidcPkceCookie',
					'readOidcPkceCookie',
					'sealOidcPkceCookie',
				);
			}

			if (accountManagement && cookie && mfa) {
				add('ConflictError');
			}

			if (apiMfa) {
				if (cookie) {
					add('createPasswordConfirmCookie');
				}

				add(
					'verifyPassword',
					'required',
					'stringRule',
					'validateObject',
					'buildOtpauthUrl',
					'generateTotpSecret',
					'findTotpStep',
					'isValidTotpEnrollmentSecret',
				);
			}
		}
	}

	const imports = selectAuthImports(renderAuthImports(context), names);

	if (target !== 'account') {
		imports.push(
			'import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";',
		);

		if (target === 'web') {
			imports.push('import type { NamespacedViewRenderer } from "@getstrata/core/view";');
		}

		const helpers = [
			'recordAuthRefusal',
			'reserveCredential',
			'deferAuthEffect',
			'authenticatePasswordUser',
			'recordAuthSuccess',
			'runWithLoginUser',
		];

		if (verify && (target === 'web' || accountManagement)) {
			helpers.push('issueSignedAuthMail');
		}

		if (target === 'web' || jsonAccounts) {
			helpers.push('createRegistration', 'completeSignedPasswordReset', 'requestPasswordReset');
		}

		if (target === 'web') {
			helpers.push('redirectTo', 'signInBrowser');

			if (mfa) {
				helpers.push('runWithLockedAccount', 'persistAuthRecovery', 'persistAuthTotp', 'enrollMfa');
			}

			if (verify) {
				helpers.push('completeSignedEmailVerification');
			}
		} else {
			if (plan.decisions.token) {
				helpers.push('authTimestamp', 'runAuthWrite');
			}

			if (cookie) {
				helpers.push('sessionUser');
			}

			if (saml || github || oidc) {
				helpers.push('completeBrowserSsoLogin');
			}

			if (plan.decisions.jsonVerification) {
				helpers.push('completeSignedEmailVerification');
			}

			if (accountManagement && cookie && mfa) {
				helpers.push('runWithLockedAccount');
			}

			if (apiMfa) {
				helpers.push('enrollMfa');
			}
		}

		imports.push(`import { ${helpers.join(', ')} } from "../auth/account.ts";`);
	}

	return `${imports.join('\n')}\n`;
}

export function selectAuthImports(
	declarations: readonly string[],
	names: ReadonlySet<string>,
): string[] {
	// The catalogue contains named imports only. Select declared dependencies while
	// retaining aliases and type-only imports; never inspect or rewrite handler code.
	return declarations.flatMap((line) => {
		const match = /^(import (?:type )?\{ )(.+)( \} from .+;)$/.exec(line);

		if (!match) {
			throw new Error(`Unsupported auth import declaration: ${line}`);
		}

		const bindings = (match[2] ?? '').split(', ').filter((binding) =>
			names.has(
				binding
					.split(' as ')
					.at(-1)
					?.replace(/^type /, '') ?? '',
			),
		);

		return bindings.length ? [`${match[1]}${bindings.join(', ')}${match[3]}`] : [];
	});
}
