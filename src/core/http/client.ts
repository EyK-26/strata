import { DEFAULT_FETCH_TIMEOUT_MS, safeFetch, type SafeFetchOptions } from '../security/safeFetch';

type ClientOptions = Pick<SafeFetchOptions, 'allowHttp' | 'allowPrivate' | 'timeoutMs'>;

/** Bind credentials to one trusted origin. Every attempt goes through the guarded transport. */
export function httpClient(origin: string, options: ClientOptions = {}) {
	const base = new URL(origin);

	const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

	if (
		!['https:', 'http:'].includes(base.protocol) ||
		base.href !== `${base.origin}/` ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 2147483647
	) {
		throw new RangeError('Expected an HTTP origin and a positive timeout in milliseconds.');
	}

	const policy = { allowPrivate: options.allowPrivate, allowHttp: options.allowHttp };

	function client(headers: Headers, attempts: number) {
		async function send(path: string, method: string, signal?: AbortSignal, body?: unknown) {
			const url = new URL(path, base);

			if (url.origin !== base.origin || url.username || url.password) {
				throw new TypeError('Expected a same-origin request.');
			}

			const init: RequestInit = { method, headers, signal };

			if (body !== undefined) {
				const json = new Headers(headers);

				json.set('content-type', 'application/json');
				init.headers = json;
				init.body = JSON.stringify(body);
			}

			const deadline = AbortSignal.timeout(timeoutMs);

			init.signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
			for (let attempt = 1; ; attempt++) {
				const response = await safeFetch(url.href, init, { ...policy, timeoutMs });

				if (
					method !== 'GET' ||
					attempt >= attempts ||
					![502, 503, 504].includes(response.status) ||
					response.headers.has('retry-after')
				) {
					return response;
				}

				await response.body?.cancel();
			}
		}

		return {
			withHeaders(values: NonNullable<RequestInit['headers']>) {
				const next = new Headers(headers);

				for (const [key, value] of new Headers(values)) {
					if (['host', 'connection', 'content-length', 'transfer-encoding'].includes(key)) {
						throw new TypeError('Transport headers cannot be overridden.');
					}

					next.set(key, value);
				}

				return client(next, attempts);
			},
			retry(count: number) {
				if (!Number.isInteger(count) || count < 1 || count > 3) {
					throw new RangeError('Use one to three GET attempts.');
				}

				return client(headers, count);
			},
			get: (path: string, signal?: AbortSignal) => send(path, 'GET', signal),
			post: (path: string, json: unknown, signal?: AbortSignal) => send(path, 'POST', signal, json),
			put: (path: string, json: unknown, signal?: AbortSignal) => send(path, 'PUT', signal, json),
			patch: (path: string, json: unknown, signal?: AbortSignal) =>
				send(path, 'PATCH', signal, json),
			delete: (path: string, signal?: AbortSignal) => send(path, 'DELETE', signal),
		};
	}

	return client(new Headers(), 1);
}
