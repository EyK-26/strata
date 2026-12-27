import { type CsrfTokenOptions, resolveCsrfTokenForRequest } from '#core/http/csrfToken';
import { type FlashSessionOptions, pullFlash } from '#core/http/flashSession';
import { currentRequestMeta } from '#core/http/requestMetaContext';

interface LayoutCookieSettings {
	readonly csrf: CsrfTokenOptions;
	readonly flash: FlashSessionOptions;
}

/**
 * The account a layout shows, on pages and error pages alike: the one the request established
 * for display. One that is no member of the workspace has no role.
 */
function displayedUser(request: Request | undefined) {
	const meta = currentRequestMeta();

	const user = request && request === meta.request ? meta.presentation?.user : undefined;

	if (!user) {
		return null;
	}

	return {
		id: user.id,
		name: user.name ?? '',
		email: user.email ?? '',
		role: user.role,
		abilities: user.abilities ?? [],
	};
}

/**
 * What every layout of one application is given. Only the request being served has a signed-in
 * user, a workspace and a CSP nonce; a CSRF token and a flash message come from the request's own
 * cookies when it is another one.
 */
function createLayoutData(
	{ csrf, flash }: LayoutCookieSettings,
	shared: Readonly<Record<string, unknown>>,
): (request: Request | undefined) => Record<string, unknown> {
	const cookies = { csrf: { ...csrf }, flash: { ...flash } };

	const values = { ...shared };

	return (request) => {
		const meta = currentRequestMeta();

		const established = request !== undefined && meta.request === request;

		return {
			currentUser: displayedUser(request),
			workspace: established ? (meta.presentation?.workspace ?? null) : null,
			csrfToken: request ? resolveCsrfTokenForRequest(request, cookies.csrf) : '',
			flash: request
				? established && meta.flash !== undefined
					? meta.flash
					: pullFlash(request, cookies.flash)
				: null,
			cspNonce: established ? (meta.resolveCspNonce?.() ?? '') : '',
			...values,
		};
	};
}

export { createLayoutData };
