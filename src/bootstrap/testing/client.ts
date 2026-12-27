/**
 * One visitor of the application under test: its own cookies and credential, and requests that
 * go through the whole HTTP pipeline in process.
 */
import { createCsrfTokenCookie, csrfCookieName, type CsrfTokenOptions } from '#core/http/csrfToken';

import type { RouteTarget } from '../router/types';

import { TestResponse } from './response';

export interface SendOptions {
	readonly headers?: Readonly<Record<string, string>>;
	readonly query?: Readonly<Record<string, string | number | boolean>>;
	/** Send `If-Match` with the ETag of an earlier response. */
	readonly match?: TestResponse;
}

export interface TestCalls {
	get(target: RouteTarget, options?: SendOptions): Promise<TestResponse>;
	/**
	 * An object body is sent as JSON; `FormData`, `URLSearchParams`, strings and bytes as they are.
	 * `{ form: values }` is sent as a browser posts a form.
	 */
	post(target: RouteTarget, body?: unknown, options?: SendOptions): Promise<TestResponse>;
	put(target: RouteTarget, body?: unknown, options?: SendOptions): Promise<TestResponse>;
	patch(target: RouteTarget, body?: unknown, options?: SendOptions): Promise<TestResponse>;
	delete(target: RouteTarget, options?: SendOptions): Promise<TestResponse>;
}

export type Credential = { readonly cookie: string } | { readonly bearer: string } | undefined;

/** What every client of one booted application shares. */
export interface ClientHost {
	readonly origin: string;
	readonly csrf: CsrfTokenOptions | undefined;
	url(name: string, params?: Readonly<Record<string, string | number>>): string;
	dispatch(request: Request): Promise<Response>;
	/** The errors a redirect takes back to a refused form. */
	formErrors(
		setCookies: readonly string[],
	): Readonly<Record<string, readonly string[]>> | undefined;
	/** The errors logged since `mark()`. */
	errorsSince(mark: number): Promise<readonly string[]>;
	mark(): number;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isRawBody(body: unknown): body is NonNullable<RequestInit['body']> {
	return (
		typeof body === 'string' ||
		body instanceof FormData ||
		body instanceof URLSearchParams ||
		body instanceof Blob ||
		body instanceof ArrayBuffer ||
		ArrayBuffer.isView(body) ||
		body instanceof ReadableStream
	);
}

/** The values of `{ form: values }`, which is all that body holds. */
function formValues(body: unknown): object | undefined {
	const values: unknown = Object(body).form;

	const alone = typeof body === 'object' && body !== null && Object.keys(body).join() === 'form';

	return alone && typeof values === 'object' && values !== null ? values : undefined;
}

/** As a browser posts a form: an unticked box and an empty choice send nothing. */
function formBody(values: object): URLSearchParams {
	return new URLSearchParams(
		Object.entries(values).flatMap(([name, value]): [string, string][] =>
			value === null || value === undefined || value === false
				? []
				: [[name, typeof value === 'object' ? JSON.stringify(value) : String(value)]],
		),
	);
}

/** The `name=value` pairs of a Cookie header, the first of a name winning. */
function cookiePairs(header: string): Map<string, string> {
	const pairs = new Map<string, string>();

	for (const pair of header.split(';')) {
		const equals = pair.indexOf('=');

		const name = pair.slice(0, equals).trim();

		if (equals > 0 && name && !pairs.has(name)) {
			pairs.set(name, pair.slice(equals + 1).trim());
		}
	}

	return pairs;
}

/** The cookies of one host: kept by name and path, dropped when the server expires them. */
export function cookieJar() {
	const cookies = new Map<string, { name: string; value: string; path: string }>();

	return {
		clear: () => cookies.clear(),
		get: (name: string) => [...cookies.values()].find((cookie) => cookie.name === name)?.value,
		header(pathname: string): string {
			return [...cookies.values()]
				.filter(
					({ path }) =>
						pathname === path || pathname.startsWith(path.endsWith('/') ? path : `${path}/`),
				)
				.map(({ name, value }) => `${name}=${value}`)
				.join('; ');
		},
		accept(headers: readonly string[]): void {
			for (const header of headers) {
				const [pair = '', ...fields] = header.split(';');

				const equals = pair.indexOf('=');

				if (equals < 1) {
					continue;
				}

				const name = pair.slice(0, equals).trim();

				const attributes = new Map(
					fields.map((field) => {
						const [key = '', ...parts] = field.trim().split('=');

						return [key.toLowerCase(), parts.join('=')];
					}),
				);

				const path = attributes.get('path') || '/';

				const maxAge = attributes.get('max-age');

				const expires =
					maxAge === undefined
						? Date.parse(attributes.get('expires') ?? '')
						: Date.now() + Number(maxAge) * 1000;

				const key = `${path}\0${name}`;

				if (expires <= Date.now()) {
					cookies.delete(key);
				} else {
					cookies.set(key, { name, value: pair.slice(equals + 1).trim(), path });
				}
			}
		},
	};
}

export function createClient(
	host: () => ClientHost,
	actor: string,
	credential: () => Promise<Credential>,
	/** The host of the visitor's workspace, when it is not the APP_URL host. */
	workspaceHost?: () => Promise<string | undefined>,
) {
	const jar = cookieJar();

	let signedIn: Promise<string | undefined> | undefined;

	/** The last page this visitor read: what a browser names as the referer of a write. */
	let page: string | undefined;

	/** Sign in on the first request, so a client can be made without awaiting. */
	const authenticate = () => {
		signedIn ??= credential().then((proof) => {
			if (proof && 'cookie' in proof) {
				jar.accept([proof.cookie]);
			}

			return proof && 'bearer' in proof ? proof.bearer : undefined;
		});

		return signedIn;
	};

	const send = async (
		method: string,
		target: RouteTarget,
		body: unknown,
		options: SendOptions = {},
	) => {
		const app = host();

		const bearer = await authenticate();

		const [name, params] = typeof target === 'string' ? [target] : target;

		const headers = new Headers(options.headers);

		// A host of the test's own, or the subdomain of the visitor's workspace.
		const requested = headers.get('host') ?? (await workspaceHost?.());

		const base = requested ? `${new URL(app.origin).protocol}//${requested}` : app.origin;

		const address = /^(\/|https?:)/.test(name) ? name : app.url(name, params);

		const url = new URL(address, base);

		for (const [key, value] of Object.entries(options.query ?? {})) {
			url.searchParams.set(key, String(value));
		}

		headers.set('host', url.host);

		if (!headers.has('accept')) {
			const api = url.pathname.startsWith('/api/');

			headers.set('accept', api ? 'application/json' : 'text/html');
		}

		// Before any page was read, the home page: a form is posted from somewhere.
		if (!SAFE_METHODS.has(method) && !headers.has('referer')) {
			headers.set('referer', page ?? `${url.origin}/`);
		}

		if (bearer && !headers.has('authorization')) {
			headers.set('authorization', `Bearer ${bearer}`);
		}

		// The request's cookies join the client's own, and win for the names they share.
		const given = cookiePairs(headers.get('cookie') ?? '');

		if (app.csrf && !bearer && !SAFE_METHODS.has(method)) {
			const cookie = csrfCookieName(app.csrf);

			if (!given.has(cookie) && jar.get(cookie) === undefined) {
				jar.accept([createCsrfTokenCookie(app.csrf).cookie]);
			}

			if (!headers.has('x-csrf-token')) {
				headers.set('x-csrf-token', decodeURIComponent(given.get(cookie) ?? jar.get(cookie) ?? ''));
			}

			if (!headers.has('origin')) {
				headers.set('origin', url.origin);
			}
		}

		const cookies = [...new Map([...cookiePairs(jar.header(url.pathname)), ...given])]
			.map(([cookie, value]) => `${cookie}=${value}`)
			.join('; ');

		if (cookies) {
			headers.set('cookie', cookies);
		}

		const etag = options.match?.headers.get('etag');

		if (options.match && !etag) {
			throw new Error('"match" needs a response that has an ETag.');
		}

		if (etag) {
			headers.set('if-match', etag);
		}

		let payload: RequestInit['body'];

		if (body !== undefined) {
			const form = formValues(body);

			if (form) {
				payload = formBody(form);
			} else if (isRawBody(body)) {
				payload = body;
			} else {
				payload = JSON.stringify(body);

				if (!headers.has('content-type')) {
					headers.set('content-type', 'application/json');
				}
			}
		}

		const mark = app.mark();

		const response = await app.dispatch(new Request(url.href, { method, headers, body: payload }));

		jar.accept(response.headers.getSetCookie());

		if (method === 'GET' && response.headers.get('content-type')?.startsWith('text/html')) {
			page = url.href;
		}

		const bytes = await response.bytes();

		return new TestResponse(
			{ method, path: url.pathname + url.search, actor },
			response,
			bytes,
			response.status >= 500 ? await app.errorsSince(mark) : [],
			response.status === 303 ? app.formErrors(response.headers.getSetCookie()) : undefined,
		);
	};

	const calls = Object.freeze<TestCalls>({
		get: (target, options) => send('GET', target, undefined, options),
		post: (target, body, options) => send('POST', target, body, options),
		put: (target, body, options) => send('PUT', target, body, options),
		patch: (target, body, options) => send('PATCH', target, body, options),
		delete: (target, options) => send('DELETE', target, undefined, options),
	});

	return {
		calls,
		/** Forget the cookies and sign in again on the next request. */
		reset() {
			jar.clear();
			signedIn = undefined;
			page = undefined;
		},
	};
}
