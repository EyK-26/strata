/** Modules of every binding an auth controller can use; each controller imports what it uses. */
const AUTH_IMPORT_CATALOGUE: readonly (readonly [module: string, names: readonly string[]])[] = [
	[
		'@getstrata/bootstrap/auth/accountWorkflows',
		[
			'parseLoginCredentials',
			'parseCredentialManagement',
			'parseTokenCredentials',
			'parseRegisterCredentials',
			'parseForgotPasswordEmail',
			'LoginCredentialsRequest',
			'TokenCredentialsRequest',
			'RegisterCredentialsRequest',
			'ForgotPasswordRequest',
			'PASSWORD_MIN_LENGTH',
			'PASSWORD_MAX_LENGTH',
		],
	],
	[
		'@getstrata/bootstrap/auth/accounts',
		[
			'enterpriseFailureResponse',
			'recordEnterpriseFailure',
			'type PasswordLoginDenial',
			'type SsoLoginOutcome',
		],
	],
	['../../bootstrap/auth.ts', ['type StarterAuthServices']],
	['@getstrata/core/auth/authContext', ['type AuthUser']],
	['@getstrata/core/contracts/authUserDirectory', ['type AuthUserRecord']],
	['@getstrata/core/http/resources', ['defineJsonResource']],
	['@getstrata/bootstrap/web/forms', ['parseFormBody']],
	['@getstrata/core/auth/oauth/providers', ['GitHubOAuthProvider']],
	['@getstrata/bootstrap/membershipService', ['changeWorkspaceMember', 'parseWorkspaceChange']],
	['@getstrata/core/errors/http', ['ConflictError', 'UnauthorizedError', 'ValidationError']],
	['@getstrata/core/validation/rules', ['required', 'stringRule', 'validateObject']],
	['@getstrata/core/http/validation', ['parseJsonBody']],
	['@getstrata/core/http/webErrorResponse', ['normalizeFieldErrors']],
	['@getstrata/core/http/flashSession', ['flashResponse']],
	['@getstrata/core/http/safeInternalPath', ['sanitizeInternalPath']],
	[
		'@getstrata/core/security/oauthState',
		[
			'createSamlStateCookie',
			'verifySamlState',
			'clearSamlStateCookie',
			'createOAuthState',
			'verifySignedOAuthStateValue',
			'clearOAuthPkceCookie',
			'readOAuthPkceCookie',
			'sealOAuthPkceCookie',
			'clearOidcPkceCookie',
			'readOidcPkceCookie',
			'sealOidcPkceCookie',
		],
	],
	['@getstrata/core/http/response', ['privateJsonResponse']],
	['@getstrata/core/http/csrfToken', ['resolveCsrfTokenForRequest']],
	['@getstrata/core/http/signedUrl', ['assertValidSignature']],
	[
		'@getstrata/bootstrap/persistenceContracts',
		['type BusinessRouteHandler', 'type EstablishedRequest'],
	],
	['@getstrata/core/view', ['type NamespacedViewRenderer']],
];

/** The import declarations of a controller: one line per module, bindings in catalogue order. */
export function renderAuthHttpImports(source: string): string {
	// Words inside string literals (messages, route options) are not bindings.
	const code = source.replace(/"(?:[^"\\\n]|\\.)*"/g, '""');

	const lines = AUTH_IMPORT_CATALOGUE.flatMap(([module, names]) => {
		const used = names.filter((name) =>
			new RegExp(`\\b${name.replace(/^type /, '')}\\b`).test(code),
		);

		if (!used.length) {
			return [];
		}

		const typeOnly = used.every((name) => name.startsWith('type '));

		return [
			typeOnly
				? `import type { ${used.map((name) => name.replace(/^type /, '')).join(', ')} } from "${module}";`
				: `import { ${used.join(', ')} } from "${module}";`,
		];
	});

	return `${lines.join('\n')}\n`;
}
