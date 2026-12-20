import type { ContentSecurityPolicyOptions } from '@getstrata/core/http/contentSecurityPolicy';
import {
	generateCspNonce,
	resolveContentSecurityPolicy,
} from '@getstrata/core/http/contentSecurityPolicy';
import {
	currentRequestMeta,
	resolveRequestId,
	runWithRequestMeta,
} from '@getstrata/core/http/requestMetaContext';

import type { Middleware } from './middleware';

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
		const vary = (headers.get('Vary') ?? '')
			.toLowerCase()
			.split(',')
			.map((field) => field.trim());

		if (!vary.includes('*')) {
			for (const field of ['Cookie', 'Authorization']) {
				if (!vary.includes(field.toLowerCase())) {
					headers.append('Vary', field);
				}
			}
		}
	}

	if (!headers.has('Cache-Control') && ((html && presentation.user) || headers.has('Set-Cookie'))) {
		headers.set('Cache-Control', 'private, no-store');
	}
}

function createSecurityHeadersMiddleware(
	options: ContentSecurityPolicyOptions = {},
	applyResponseHeaders?: (request: Request, headers: Headers) => void,
): Middleware {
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

	return async (request: Request, next: () => Promise<Response>) => {
		const nonce = generateCspNonce();

		const existing = currentRequestMeta();

		const presentation = (existing.request === request && existing.presentation) || {};

		return await runWithRequestMeta(
			{
				...existing,
				request,
				requestId: resolveRequestId(request),
				cspNonce: nonce,
				presentation,
			},
			async () => {
				const response = await next();

				const result = new Response(response.body, {
					status: response.status,
					statusText: response.statusText,
					headers: response.headers,
				});

				const headers = result.headers;

				applyBrowserCachePolicy(headers, presentation);

				headers.set('X-Content-Type-Options', 'nosniff');
				headers.set('X-Frame-Options', 'DENY');
				headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
				headers.set('X-XSS-Protection', '0');
				headers.set('Cross-Origin-Opener-Policy', 'same-origin');
				headers.set(
					'Permissions-Policy',
					'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
				);
				headers.set(
					'Content-Security-Policy',
					resolveContentSecurityPolicy(response, { ...options, nonce }),
				);

				if (options.production) {
					headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
				}

				applyResponseHeaders?.(request, headers);

				return result;
			},
		);
	};
}

export type { ContentSecurityPolicyOptions };
export { createSecurityHeadersMiddleware };
