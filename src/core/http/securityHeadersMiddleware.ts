import { languageVary } from '../language/language';

import type { ContentSecurityPolicyOptions } from './contentSecurityPolicy';
import {
	generateCspNonce,
	resolveHtmlContentSecurityPolicy,
	strictApiContentSecurityPolicy,
} from './contentSecurityPolicy';
import type { createCsrfResponsePolicy } from './csrfMiddleware';
import type { Middleware } from './middleware';
import {
	currentRequestMeta,
	type RequestMeta,
	resolveRequestId,
	runWithRequestMeta,
} from './requestMetaContext';
import { addVary } from './vary';

/** Whether an answer of this content type may hold a text in the visitor's language. */
function speaksToVisitor(contentType: string | null): boolean {
	const type = contentType?.split(';', 1)[0]?.trim().toLowerCase();

	// Any text a handler writes, feeds and CSV too; style sheets and scripts hold none.
	return !type || /^text\/(?!css$|javascript$)|(json|xml)$/.test(type);
}

function applyBrowserCachePolicy(
	headers: Headers,
	presentation: NonNullable<ReturnType<typeof currentRequestMeta>['presentation']>,
): void {
	const { expiredSession } = presentation;

	if (
		expiredSession &&
		!headers.getSetCookie().some((cookie) => cookie.startsWith(`${expiredSession.name}=`))
	) {
		headers.append('Set-Cookie', expiredSession.expiredHeader);
	}

	const html = headers.get('Content-Type')?.toLowerCase().startsWith('text/html');

	if (html) {
		addVary(headers, ['Cookie', 'Authorization']);
	}

	const unset = !headers.has('Cache-Control');

	// A cookie is one visitor's, so what sets one is never for a shared cache.
	const shared =
		headers.has('Set-Cookie') &&
		!/\b(private|no-store)\b/i.test(headers.get('Cache-Control') ?? '');

	// HTML for a signed-in visitor may name them, so the route's own header does not apply.
	if ((html && presentation.user) || shared || (unset && presentation.privateResponse)) {
		headers.set('Cache-Control', 'private, no-store');
	}
}

function createSecurityHeadersMiddleware(
	options: ContentSecurityPolicyOptions = {},
	applyResponseHeaders?: (request: Request, headers: Headers) => void,
	presentationDefaults?: Pick<RequestMeta, 'jsonErrorRenderer' | 'errorFormat'> & {
		csrf?: ReturnType<typeof createCsrfResponsePolicy>;
	},
): Middleware {
	// One request-local scope owns error presentation, nonce and token demand.
	const prepareCsrf = presentationDefaults?.csrf;

	const errorFormat = presentationDefaults?.errorFormat;

	const jsonErrorRenderer = presentationDefaults?.jsonErrorRenderer;

	options = Object.freeze({
		...options,
		directives: options.directives
			? Object.fromEntries(
					Object.entries(options.directives).map(([key, value]) => [
						key,
						Array.isArray(value) ? [...value] : value,
					]),
				)
			: undefined,
	});

	// The native JSON response has a single header. Keep the template private,
	// then let Response copy it before per-request headers are added.
	const jsonType = 'application/json;charset=utf-8';

	const fixed = {
		'X-Content-Type-Options': 'nosniff',
		'X-Frame-Options': 'DENY',
		'Referrer-Policy': 'strict-origin-when-cross-origin',
		'X-XSS-Protection': '0',
		'Cross-Origin-Opener-Policy': 'same-origin',
		'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
	};

	const hsts = 'max-age=31536000; includeSubDomains';

	const json = new Headers({
		...fixed,
		'Content-Type': jsonType,
		'Content-Security-Policy': strictApiContentSecurityPolicy(),
	});

	if (options.production) {
		json.set('Strict-Transport-Security', hsts);
	}

	const defaults = Object.entries(fixed);

	return (request: Request, next: () => Promise<Response>) => {
		let nonce: string | undefined;

		const resolveCspNonce = () => (nonce ??= generateCspNonce());

		const existing = currentRequestMeta();

		const presentation = (existing.request === request && existing.presentation) || {};

		const inherited = existing.request === request ? existing.resolveCsrfToken : undefined;

		const csrf = inherited ? undefined : prepareCsrf?.(request);

		return runWithRequestMeta(
			{
				...existing,
				request,
				errorFormat: errorFormat ?? existing.errorFormat,
				jsonErrorRenderer: jsonErrorRenderer ?? existing.jsonErrorRenderer,
				requestId: resolveRequestId(request),
				resolveCspNonce,
				resolveCsrfToken: inherited ?? csrf?.demand,
				csrfToken: existing.request === request ? existing.csrfToken : undefined,
				presentation,
			},
			async () => {
				const response = await next();

				const source = response.headers;

				const contentType = source.get('Content-Type');

				const cookie = csrf?.cookie(source);

				const plain =
					!presentation.expiredSession && source.count === 1 && contentType === jsonType;

				const result = new Response(response.body, {
					status: response.status,
					statusText: response.statusText,
					headers: plain ? json : source,
				});

				const headers = result.headers;

				if (cookie) {
					headers.append('Set-Cookie', cookie);
				}

				if (!plain || cookie || presentation.privateResponse) {
					applyBrowserCachePolicy(headers, presentation);
				}

				if (!plain) {
					for (const [key, value] of defaults) {
						headers.set(key, value);
					}

					headers.set(
						'Content-Security-Policy',
						contentType?.toLowerCase().includes('text/html')
							? (presentation.contentSecurityPolicy ??
									resolveHtmlContentSecurityPolicy({ ...options, nonce: resolveCspNonce() }))
							: strictApiContentSecurityPolicy(),
					);

					if (options.production) {
						headers.set('Strict-Transport-Security', hsts);
					}
				}

				const languageHeaders = languageVary();

				// A SCIM client is a program: its answers are always English.
				if (
					languageHeaders.length &&
					!existing.scim &&
					!existing.staticFile &&
					speaksToVisitor(contentType)
				) {
					addVary(headers, languageHeaders);
				}

				applyResponseHeaders?.(request, headers);

				return result;
			},
		);
	};
}

export type { ContentSecurityPolicyOptions };
export { createSecurityHeadersMiddleware };
