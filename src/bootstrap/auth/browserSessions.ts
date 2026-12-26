import { runWithAuthContext } from '#core/auth/authContext';
import {
	clearIntendedUrlCookie,
	isStashableIntendedPath,
	readIntendedUrl,
} from '#core/auth/intendedUrlCookie';
import { createPasswordConfirmCookie } from '#core/auth/passwordConfirmCookie';
import { createCsrfTokenCookie } from '#core/http/csrfToken';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import { sanitizeInternalPath } from '#core/http/safeInternalPath';

import type { SessionCreateMeta } from '../web/session';

import type { AccountRecord } from './accountDirectory';
import type { AccountFlowContext, AccountRequestPorts, AccountSettings } from './accountFlows';

export type EnterpriseLoginProof = { readonly scope: string; readonly maxAgeSeconds: number };

export function redirectTo(path: string, status = 302): Response {
	return new Response(null, { status, headers: { location: path } });
}

export function createBrowserSessions(
	context: Pick<
		AccountFlowContext,
		'csrf' | 'intendedUrl' | 'oidcLogout' | 'pendingMfa' | 'session'
	> &
		AccountSettings<'enterpriseSession' | 'passwordConfirmation' | 'sessionCookie'>,
) {
	const { config } = context;

	function sessionUser(record: AccountRecord) {
		return {
			id: record.id,
			name: record.name ?? record.email ?? '',
			email: record.email ?? '',
			is_admin: record.role === 'admin',
			is_active: record.is_active,
			auth_version: record.auth_version,
		};
	}

	function session(ports: AccountRequestPorts) {
		if (!context.session) {
			throw new TypeError('Session workflows require the session guard.');
		}

		return context.session(ports);
	}

	/** Starts a cookie session for an account whose credentials were proved under its lock. */
	async function startSession(
		ports: AccountRequestPorts,
		request: Request,
		record: AccountRecord,
		scope?: SessionCreateMeta['scope'],
	) {
		const { setCookie } = await session(ports).signIn(sessionUser(record), {
			request,
			// SESSION_TTL_SECONDS may have been lowered since the scope was issued.
			scope: scope && {
				...scope,
				expiresAt: Math.min(
					scope.expiresAt,
					Date.now() + config.sessionCookie.maxAgeSeconds * 1000,
				),
			},
		});

		return setCookie;
	}

	function requestedLoginDestination(request: Request): string | null {
		const url = new URL(request.url);

		if (url.pathname !== '/login' && url.pathname !== '/login/mfa') {
			return null;
		}

		const path = sanitizeInternalPath(url.searchParams.get('redirect') ?? '', '');

		return path && isStashableIntendedPath(path) ? path : null;
	}

	function rotateBrowserCsrf(response: Response): Response;
	function rotateBrowserCsrf(render: () => Promise<Response>): Promise<Response>;
	function rotateBrowserCsrf(output: Response | (() => Promise<Response>)) {
		if (!context.csrf) {
			throw new TypeError('Session workflows require CSRF configuration.');
		}

		const { token, cookie } = createCsrfTokenCookie(context.csrf);

		const attach = (response: Response) => {
			response.headers.append('set-cookie', cookie);

			return response;
		};

		if (typeof output === 'function') {
			// Forms rendered in the rotating response must submit the token from its new cookie.
			const meta = { ...currentRequestMeta(), csrfToken: token, resolveCsrfToken: () => token };

			return Promise.resolve(runWithRequestMeta(meta, output)).then(attach);
		}

		return attach(output);
	}

	async function signInBrowserSession(
		request: Request,
		ports: AccountRequestPorts,
		record: AccountRecord,
		confirm = false,
		proof?: EnterpriseLoginProof,
	) {
		const location =
			requestedLoginDestination(request) ?? readIntendedUrl(request, context.intendedUrl) ?? '/';

		// A provider's session never outlives the application's own.
		const scope = proof && {
			value: proof.scope,
			expiresAt:
				Date.now() + Math.min(proof.maxAgeSeconds, config.sessionCookie.maxAgeSeconds) * 1000,
		};

		const signed = await session(ports).signInRedirect(sessionUser(record), location, 302, {
			request,
			scope,
		});

		if (confirm) {
			const cookie = signed.headers.getSetCookie()[0]?.split(';')[0] ?? '';

			const next = new Request(request.url, { headers: { cookie } });

			const confirmation = runWithAuthContext(null, 'session', () =>
				createPasswordConfirmCookie(
					record.id,
					record.auth_version,
					config.passwordConfirmation,
					next,
				),
			);

			signed.headers.append('set-cookie', confirmation);
		}

		signed.headers.append('set-cookie', clearIntendedUrlCookie(context.intendedUrl));

		return rotateBrowserCsrf(signed);
	}

	function pendingMfa() {
		if (!context.pendingMfa) {
			throw new TypeError('The MFA challenge requires MFA and the session guard.');
		}

		return context.pendingMfa;
	}

	return {
		session,
		startSession,
		requestedLoginDestination,
		rotateBrowserCsrf,
		signInBrowserSession,
		pendingMfa,
		methods: {
			/** Ends the request's cookie session; returns the cookie that clears it. */
			async signOut(ports: AccountRequestPorts, request: Request): Promise<string> {
				const { setCookie } = await session(ports).signOut(request);

				return setCookie;
			},

			/** Ends the request's cookie session and redirects the browser. */
			async signOutBrowser(ports: AccountRequestPorts, request: Request, location: string) {
				const manager = session(ports);

				const tenantId = ports.established.tenant.id;

				const scope = manager.store.sessionScopeFromRequest(request);

				const enterprise = scope && config.enterpriseSession(request, tenantId, scope.value);

				const response = await manager.signOutRedirect(request, location);

				if (
					enterprise &&
					enterprise.mechanism === 'oidc' &&
					enterprise.connection.options.rpInitiatedLogout
				) {
					const url = await context.oidcLogout?.(request, tenantId)?.catch(() => undefined);

					if (url) {
						response.headers.set('location', url);

						return rotateBrowserCsrf(
							new Response(null, { status: 303, headers: response.headers }),
						);
					}
				}

				return rotateBrowserCsrf(response);
			},
		},
	};
}
