/** What the HTTP kernel of a boot reads of its settings and accounts. */

import { createScimAuthenticator } from '#core/auth/scimAuthMiddleware';
import { clearSessionCookie, sessionBrowserCookieName } from '#core/auth/sessionCookie';
import { csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { isViewsMode } from '#core/runtime/frontendMode';

import type { HttpPersistenceOptions } from '../persistenceContracts';

import type { Declared } from './declare';

export function httpSettings({
	auth,
	authEvents,
	cookies,
	definition,
	env,
	flash,
	frontendMode,
	intendedUrl,
	production,
	requestWorkspace,
	responsePolicy,
	workspaceHosts,
}: Declared): HttpPersistenceOptions {
	const views = isViewsMode(frontendMode);

	return Object.freeze({
		extensions: definition.http,
		metadata: auth.metadata,
		authEvents,
		invalidSessionCookie: {
			name: sessionBrowserCookieName(
				auth.config.sessionCookie.cookieName,
				auth.config.sessionCookie.production,
			),
			expiredHeader: clearSessionCookie(auth.config.sessionCookie),
		},
		responsePolicy,
		intendedUrl,
		flash,
		cookies,
		features: {
			emailVerificationRequired: auth.config.emailVerification !== false,
			viewsEnabled: views,
			sessionEnabled: auth.config.sessionEnabled,
			tokenEnabled: auth.config.tokenEnabled,
			basicEnabled: auth.config.basicEnabled,
			etagEnabled: env.FEATURE_ETAG !== 'false',
		},
		csrf:
			auth.config.sessionEnabled !== false || views
				? {
						token: csrfTokenOptionsFromEnvironment(env),
						allowDevelopmentHeaders: !production && env.AUTH_DEV_HEADERS === 'true',
					}
				: undefined,
		workspaces: definition.workspaces,
		production,
		allowWorkspaceDevHeaders: !production && env.WORKSPACE_DEV_HEADERS === 'true',
		signatureSecret: auth.config.signatureSecret,
		passwordConfirmation: auth.config.passwordConfirmation,
		workspaceSelection: workspaceHosts,
		scim: auth.config.scimWorkspaceForToken
			? createScimAuthenticator({
					authEvents,
					resolveToken: auth.config.scimWorkspaceForToken,
					resolveWorkspace: requestWorkspace
						? (_database, id) => requestWorkspace(id)
						: definition.resolveWorkspace,
				})
			: undefined,
	});
}
