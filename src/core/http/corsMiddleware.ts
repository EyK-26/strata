import type { Middleware } from './middleware';

interface CorsConfig {
	allowedOrigins: string[];
	allowedMethods: string[];
	allowedHeaders: string[];
	maxAgeSeconds: number;
}

/** Explicit application-owned origin and request-header policy. Omitted origins grant no cross-origin access. */
interface CorsOptions {
	additionalAllowedHeaders?: readonly string[];
	allowedOrigins?: readonly string[];
}

function additionalHeaders(options: CorsOptions): string[] {
	const supplied =
		options.additionalAllowedHeaders === undefined ? [] : options.additionalAllowedHeaders;

	if (!Array.isArray(supplied)) {
		throw new TypeError('CORS additionalAllowedHeaders must be an array of header names.');
	}

	const names: unknown[] = [...supplied];

	return names.map((name) => {
		// HTTP field-name token syntax. A wildcard is never an application-approved name.
		if (typeof name !== 'string' || name === '*' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
			throw new TypeError(
				'CORS additional headers must be explicit valid HTTP header names; wildcards are not allowed.',
			);
		}

		return name;
	});
}

function resolveCorsConfig(options: CorsOptions = {}): CorsConfig {
	const extraHeaders = additionalHeaders(options);

	if (
		options.allowedOrigins !== undefined &&
		(!Array.isArray(options.allowedOrigins) ||
			options.allowedOrigins.some((origin) => typeof origin !== 'string'))
	) {
		throw new TypeError('CORS allowedOrigins must be an array of origins.');
	}

	return {
		allowedOrigins: [...(options.allowedOrigins ?? [])]
			.map((origin) => origin.trim())
			.filter(Boolean),
		allowedMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
		allowedHeaders: [
			'Authorization',
			'Content-Type',
			'X-Request-Id',
			'X-Tenant-Id',
			'X-Authenticated-User-Id',
			'X-Authenticated-User-Role',
			'If-Match',
			'If-None-Match',
			'X-CSRF-Token',
			'X-Password-Confirmation',
			...extraHeaders,
		].filter(
			(name, index, names) =>
				names.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === index,
		),
		maxAgeSeconds: 86_400,
	};
}

function createCorsMiddleware(
	options: CorsOptions = {},
	{ handlePreflight = true }: { handlePreflight?: boolean } = {},
): Middleware {
	const applyHeaders = createCorsResponseHeaders(options);

	return async (request: Request, next: () => Promise<Response>) => {
		if (handlePreflight && request.method === 'OPTIONS') {
			const response = new Response(null, { status: 204 });

			applyHeaders(request, response.headers);

			return response;
		}

		const response = await next();

		const result = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});

		applyHeaders(request, result.headers);

		return result;
	};
}

/** Response headers a browser client reads from another origin, beside the safelisted ones. */
const EXPOSED_HEADERS = ['ETag', 'Retry-After', 'X-Request-Id'];

/** Keep what a handler already exposes. */
function exposeHeaders(headers: Headers): void {
	const names = [
		...(headers.get('Access-Control-Expose-Headers')?.split(',') ?? []),
		...EXPOSED_HEADERS,
	].map((name) => name.trim());

	headers.set('Access-Control-Expose-Headers', [...new Set(names.filter(Boolean))].join(', '));
}

/** Compile the application policy once. The caller owns the outgoing response headers. */
function createCorsResponseHeaders(options: CorsOptions = {}) {
	const captured = resolveCorsConfig(options);

	const allowAll = captured.allowedOrigins.includes('*');

	const allowedOrigins = new Set(captured.allowedOrigins);

	const methods = captured.allowedMethods.join(', ');

	const allowedHeaders = captured.allowedHeaders.join(', ');

	const maxAge = String(captured.maxAgeSeconds);

	return (request: Request, headers: Headers) => {
		const vary = headers.get('Vary');

		if (!vary) {
			headers.set('Vary', 'Origin');
		} else {
			const fields = vary
				.split(',')
				.map((field) => field.trim())
				.filter(Boolean);

			if (!fields.includes('*')) {
				if (!fields.some((field) => field.toLowerCase() === 'origin')) {
					fields.push('Origin');
				}

				headers.set('Vary', fields.join(', '));
			}
		}

		const origin = allowAll ? '*' : request.headers.get('origin');

		if (origin && (allowAll || allowedOrigins.has(origin))) {
			headers.set('Access-Control-Allow-Origin', origin);
			headers.set('Access-Control-Allow-Methods', methods);
			headers.set('Access-Control-Allow-Headers', allowedHeaders);
			headers.set('Access-Control-Max-Age', maxAge);
			exposeHeaders(headers);

			if (!allowAll) {
				headers.set('Access-Control-Allow-Credentials', 'true');
			}
		}
	};
}

export type { CorsConfig, CorsOptions };
export { createCorsMiddleware, createCorsResponseHeaders, resolveCorsConfig };
