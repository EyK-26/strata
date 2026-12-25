/**
 * Source of the generated client's runtime. It is emitted into the client file, so it has no
 * imports and uses only web platform APIs.
 */

const source = (text: string): string => text.replace(/^\n/, '');

const errorStatuses = [
	300, 301, 302, 303, 304, 305, 307, 308, 400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410,
	411, 412, 413, 414, 415, 416, 417, 418, 421, 422, 423, 424, 425, 426, 428, 429, 431, 451, 500,
	501, 502, 503, 504, 505, 506, 507, 508, 510, 511, 520, 521, 522, 523, 524, 525, 526, 527, 530,
];

export function sdkResultTypes(): string {
	return source(`
export type SuccessStatus = 200 | 201 | 202 | 203 | 204 | 205 | 206;

export type ErrorStatus = ${errorStatuses.join(' | ')};

export interface Success<Status extends number, Data> {
	ok: true;
	status: Status;
	data: Data;
	etag: string | undefined;
	headers: globalThis.Headers;
	/** The body is already read. Use \`request\` to read it yourself. */
	response: globalThis.Response;
}

export interface Failure<Status extends number, Body = unknown> {
	ok: false;
	status: Status;
	/** The server's \`error\`, \`detail\` or \`message\`, or \`HTTP <status>\`. */
	error: string;
	/** The server's stable reason, such as \`precondition_failed\`; absent from a foreign answer. */
	code: string | undefined;
	body: Body;
	headers: globalThis.Headers;
	response: globalThis.Response;
}

export type FieldErrors<Field extends string = never> = { [name: string]: string[] | undefined } & {
	[Name in Field]?: string[];
};

export interface ValidationFailure<Body, Field extends string = never> extends Failure<422, Body> {
	errors: FieldErrors<Field>;
}

/** A status the API document does not describe for the operation. */
export type OtherFailure<Documented extends number> = Failure<Exclude<ErrorStatus, Documented>>;

/** A successful or CSRF response the client cannot give the documented type. */
export class UnexpectedResponseError extends Error {
	readonly response: globalThis.Response;

	constructor(message: string, response: globalThis.Response) {
		super(message);
		this.name = 'UnexpectedResponseError';
		this.response = response;
	}
}

export interface CallOptions<Headers = Record<string, string>> {
	signal?: globalThis.AbortSignal;
	headers?: Headers;
}
`);
}

export function sdkClientOptions(csrf: boolean): string {
	const common = `	/** An http or https origin, optionally with a path prefix. Defaults to the page's origin. */
	baseUrl?: string;
	fetch?: (url: string, init: globalThis.RequestInit) => Promise<globalThis.Response>;
	/** Sent with every request. */
	headers?: Record<string, string>;
	credentials?: globalThis.RequestCredentials;
`;

	const token = `	/** Sent as a bearer credential. A function is called for every request. */
	token?: string | (() => string | undefined | Promise<string | undefined>);
`;

	return source(
		csrf
			? `
interface CommonClientOptions {
${common}}

interface TokenClientOptions extends CommonClientOptions {
${token}	csrf?: false;
}

interface CookieClientOptions extends CommonClientOptions {
	/** A cookie session: send its CSRF token on unsafe requests. */
	csrf: true;
	token?: never;
}

export type ClientOptions = TokenClientOptions | CookieClientOptions;
`
			: `
export interface ClientOptions {
${common}${token}}
`,
	);
}

// Names starting with \`$\` are internal: no generated type or argument can contain one.
const transport = `
type $Request = (path: string, init?: globalThis.RequestInit) => Promise<globalThis.Response>;

/** Backslashes, tabs and line breaks are rewritten by URL parsing and can change the host. */
const $unsafeUrl = /[\\\\\\t\\r\\n]/;

function $createTransport(options: ClientOptions): $Request {
	const base = (options.baseUrl ?? '').replace(/\\/+$/, '');
	if ($unsafeUrl.test(base) || /[?#]/.test(base)) {
		throw new TypeError('baseUrl must be an origin with an optional path.');
	}
	const page = (globalThis as { location?: { href: string } }).location?.href;
	const anchor = page ?? 'http://origin.invalid/';
	const root = new globalThis.URL(base + '/', anchor);
	// A base naming its own host; a bare path keeps the page's scheme.
	const absolute = globalThis.URL.canParse(base) || base.startsWith('//');
	if ((absolute && !/^https?:$/.test(root.protocol)) || root.username || root.password) {
		throw new TypeError('baseUrl must be an http or https URL without a username or password.');
	}

	return async (path, init = {}) => {
		// Anything else could send the credentials to another host or outside the base path.
		const target = path.startsWith('/') && !$unsafeUrl.test(path) ? new globalThis.URL(base + path, anchor) : undefined;
		if (!target || target.origin !== root.origin || !target.pathname.startsWith(root.pathname)) {
			throw new TypeError('A request path must start with "/" and stay under the base URL.');
		}
		const headers = new globalThis.Headers(options.headers);
		new globalThis.Headers(init.headers).forEach((value, name) => headers.set(name, value));
		if (!headers.has('Authorization')) {
			const token = typeof options.token === 'function' ? await options.token() : options.token;
			if (token) headers.set('Authorization', 'Bearer ' + token);
		}
		const credentials = init.credentials ?? options.credentials;
		// Called unbound: a custom fetch must not receive the options object.
		const send = options.fetch ?? globalThis.fetch;
		// A relative URL would be resolved again, against a <base href> the check did not use.
		const url = page || absolute ? target.href : base + path;
		return send(url, { ...init, headers, ...(credentials ? { credentials } : {}) });
	};
}
`;

const csrfTransport = `
function $withCsrf(send: $Request, tokenPath: string, header: string, mismatch: string): $Request {
	let cached: Promise<string> | undefined;

	const load = async (signal: globalThis.AbortSignal | null | undefined) => {
		const response = await send(tokenPath, { redirect: 'error', ...(signal ? { signal } : {}) });
		const body: unknown = await response.clone().json().catch(() => undefined);
		if (!response.ok || !$isRecord(body) || typeof body.token !== 'string' || !body.token) {
			throw new UnexpectedResponseError(
				'The CSRF token endpoint ' + tokenPath + ' returned ' + response.status + ' without a JSON token.',
				response,
			);
		}
		return body.token;
	};

	const obtain = async (signal: globalThis.AbortSignal | null | undefined): Promise<{ pending: Promise<string>; token: string }> => {
		const own = !cached;
		const pending = (cached ??= load(signal));
		try {
			return { pending, token: await pending };
		} catch (error) {
			if (cached === pending) cached = undefined;
			// The shared request may have been aborted by the caller that started it.
			if (own || signal?.aborted) throw error;
			return obtain(signal);
		}
	};

	return async (path, init = {}) => {
		const method = (init.method ?? 'GET').toUpperCase();
		if (['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(method) || new globalThis.Headers(init.headers).has(header)) {
			return send(path, init);
		}
		const attempt = async () => {
			const { pending, token } = await obtain(init.signal);
			const headers = new globalThis.Headers(init.headers);
			headers.set(header, token);
			return { pending, response: await send(path, { ...init, headers }) };
		};
		const first = await attempt();
		if (first.response.status !== 403) return first.response;
		const body: unknown = await first.response.clone().json().catch(() => undefined);
		if (!$isRecord(body) || body.code !== mismatch) return first.response;
		if (cached === first.pending) cached = undefined;
		// A stream cannot be sent twice.
		return init.body instanceof globalThis.ReadableStream ? first.response : (await attempt()).response;
	};
}
`;

const calls = `
type $Kind = 'json' | 'page' | 'text' | 'blob' | 'stream' | '';

interface $Payload {
	body?: globalThis.BodyInit;
	type?: string;
}

interface $Call {
	method: string;
	path: string;
	options?: { signal?: globalThis.AbortSignal; headers?: object; ifMatch?: string | undefined } | undefined;
	payload?: $Payload;
	/** How to read each documented success status. Absent: any success is accepted. */
	expect?: Readonly<Record<number, $Kind>>;
}

function $isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function $isJson(response: globalThis.Response): boolean {
	const type = (response.headers.get('Content-Type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
	return type === 'application/json' || type.endsWith('+json');
}

async function $readBody(response: globalThis.Response, method: string, kind: $Kind): Promise<unknown> {
	if (method === 'HEAD' || response.status === 204 || response.status === 205 || response.status === 304) {
		return undefined;
	}
	if (kind === 'text') return response.text();
	if (kind === 'blob') return response.blob();
	if (kind === 'stream') return response.body;
	if ($isJson(response)) {
		const text = await response.text();
		if (!text) return undefined;
		try {
			return JSON.parse(text) as unknown;
		} catch {
			if (response.ok) throw new UnexpectedResponseError('The response is not valid JSON.', response);
			return text;
		}
	}
	const type = response.headers.get('Content-Type')?.toLowerCase() ?? '';
	if (type.startsWith('text/event-stream')) return response.body;
	if (!type) return (await response.text()) || undefined;
	return type.startsWith('text/') || type.includes('xml') ? response.text() : response.blob();
}

/** The same normalisation the framework applies to the details of a validation failure. */
function $fieldErrors(details: unknown): Record<string, string[]> {
	return Object.fromEntries(
		Object.entries($isRecord(details) ? details : {}).flatMap(([field, messages]): [string, string[]][] => {
			if (typeof messages === 'string') return [[field, [messages]]];
			return Array.isArray(messages)
				? [[field, messages.filter((message): message is string => typeof message === 'string')]]
				: [];
		}),
	);
}

async function $call<Result>(request: $Request, input: $Call): Promise<Result> {
	const { method, path, options, payload, expect } = input;
	// A record that was not read has no tag, and writing without one overwrites whatever it holds.
	if (options && 'ifMatch' in options && options.ifMatch === undefined && method !== 'GET' && method !== 'HEAD') {
		throw new TypeError(
			method + ' ' + path + ': ifMatch is undefined. Pass the etag the record was read with, or leave ifMatch out to write whatever it holds.',
		);
	}
	const headers = new globalThis.Headers();
	for (const [name, value] of Object.entries(options?.headers ?? {})) {
		if (value !== undefined) headers.set(name, String(value));
	}
	if (options?.ifMatch !== undefined) headers.set('If-Match', options.ifMatch);
	if (payload?.type) headers.set('Content-Type', payload.type);
	const response = await request(path, {
		method,
		headers,
		redirect: 'error',
		...(payload?.body === undefined ? {} : { body: payload.body }),
		...(options?.signal ? { signal: options.signal } : {}),
	});
	const { status } = response;
	const etag = response.headers.get('ETag') ?? undefined;
	const unexpected = (problem: string) =>
		new UnexpectedResponseError(method + ' ' + path + ' returned ' + problem + '.', response);
	let result: unknown;
	if (response.ok) {
		const kind = expect ? expect[status] : '';
		if (kind === undefined) throw unexpected('the undocumented status ' + status);
		const json = kind === 'json' || kind === 'page';
		if (json && !$isJson(response)) throw unexpected('a response that is not JSON');
		let data = await $readBody(response, method, kind);
		let page: { meta?: unknown } = {};
		if (json && data === undefined) throw unexpected('an empty response');
		if (kind === 'page') {
			if (!$isRecord(data) || !Array.isArray(data.data) || !$isRecord(data.meta)) {
				throw unexpected('a response that is not a page');
			}
			page = { meta: data.meta };
			data = data.data;
		}
		result = { ok: true, status, data, ...page, etag, headers: response.headers, response };
	} else {
		const body = await $readBody(response, method, '');
		const reason = $isRecord(body)
			? [body.error, body.detail, body.message].find((value) => typeof value === 'string' && value !== '')
			: undefined;
		result = {
			ok: false,
			status,
			error: reason ?? 'HTTP ' + status,
			code: $isRecord(body) && typeof body.code === 'string' ? body.code : undefined,
			body,
			...(status === 422 ? { errors: $fieldErrors($isRecord(body) ? body.details : undefined) } : {}),
			headers: response.headers,
			response,
		};
	}
	return result as Result;
}
`;

const segment = `
function $segment(value: string | number): string {
	const text = String(value);
	// These would address a different route.
	if (text === '' || text === '.' || text === '..') {
		throw new TypeError('Invalid path parameter: "' + text + '".');
	}
	return encodeURIComponent(text);
}
`;

const encoders: Readonly<Record<string, string>> = {
	json: `
function $json(body: unknown, type = 'application/json'): $Payload {
	return body === undefined ? {} : { body: JSON.stringify(body), type };
}
`,
	raw: `
function $raw(body: unknown, type: string): $Payload {
	return body === undefined ? {} : { body: body as globalThis.BodyInit, type };
}
`,
	// The platform writes the multipart boundary, so no content type is set.
	multipart: `
function $multipart(body: unknown): $Payload {
	if (body === undefined) return {};
	if (body instanceof globalThis.FormData) return { body };
	if (!$isRecord(body)) throw new TypeError('Expected FormData or an object for the multipart body');
	const data = new globalThis.FormData();
	for (const [name, value] of Object.entries(body)) {
		if (value === undefined) continue;
		if (typeof value !== 'string' && !(value instanceof globalThis.Blob)) {
			throw new TypeError('Expected a string or Blob in multipart field ' + name);
		}
		data.append(name, value);
	}
	return { body: data };
}
`,
	form: `
function $form(body: unknown, type: string): $Payload {
	if (body === undefined) return {};
	if (!$isRecord(body)) throw new TypeError('Expected an object for the URL-encoded body');
	const encoded = new globalThis.URLSearchParams();
	for (const [name, value] of Object.entries(body)) {
		if (value === undefined) continue;
		if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
			throw new TypeError('Expected a scalar value in URL-encoded body field ' + name);
		}
		encoded.append(name, String(value));
	}
	return { body: encoded.toString(), type };
}
`,
};

/** Encodes each value on its own so a data comma stays distinct from a form delimiter. */
const query = `
type $QueryStyle = 'scalar' | 'repeat' | 'array' | 'properties' | 'object' | 'deepObject';

function $query(values: object | undefined, parameters: ReadonlyArray<readonly [name: string, style: $QueryStyle, required: boolean]>): string {
	const query: string[] = [];
	const owners = new globalThis.Map<string, string>();
	const component = (name: string, input: unknown) => {
		if (input !== null && typeof input !== 'string' && typeof input !== 'number' && typeof input !== 'boolean') {
			throw new TypeError('Expected a scalar value in query parameter ' + name);
		}
		return new globalThis.URLSearchParams([['', String(input)]]).toString().slice(1);
	};
	for (const [name, style] of parameters) {
		if (style !== 'properties' && style !== 'deepObject') owners.set(component(name, name), name);
	}
	for (const [name, style, required] of parameters) {
		if (!values || !Object.prototype.hasOwnProperty.call(values, name)) {
			if (required) throw new TypeError('Required query parameter: ' + name);
			continue;
		}
		const value: unknown = (values as Record<string, unknown>)[name];
		if (value === undefined) continue;
		const count = query.length;
		const append = (key: string, encoded: string) => {
			const encodedKey = component(name, key);
			const owner = owners.get(encodedKey);
			if (owner !== undefined && owner !== name) {
				throw new TypeError('Query key ' + key + ' is shared by parameters ' + owner + ' and ' + name);
			}
			owners.set(encodedKey, name);
			query.push(encodedKey + '=' + encoded);
		};
		if (style === 'scalar') {
			append(name, component(name, value));
		} else if (style === 'array' || style === 'repeat') {
			if (!Array.isArray(value)) throw new TypeError('Expected an array in query parameter ' + name);
			const items = Array.from(value as unknown[], (item) => component(name, item));
			if (style === 'array') append(name, items.join(','));
			else for (const item of items) append(name, item);
		} else {
			if (!$isRecord(value)) throw new TypeError('Expected an object in query parameter ' + name);
			const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
			if (style === 'object') {
				append(name, entries.flatMap(([key, entry]) => [component(name, key), component(name, entry)]).join(','));
			} else {
				for (const [key, entry] of entries) {
					append(style === 'deepObject' ? name + '[' + key + ']' : key, component(name, entry));
				}
			}
		}
		if (required && query.length === count) {
			throw new TypeError('Required query parameter ' + name + ' must produce at least one query entry');
		}
	}
	return query.length ? '?' + query.join('&') : '';
}
`;

interface SdkRuntimeFeatures {
	/** A document without operations needs only the transport. */
	readonly operations: boolean;
	readonly csrf: boolean;
	readonly segment: boolean;
	readonly query: boolean;
	readonly encoders: ReadonlySet<string>;
}

/** Only the helpers the operations use, so the file also passes `noUnusedLocals`. */
export function sdkRuntime(features: SdkRuntimeFeatures): string {
	return [
		transport,
		...(features.csrf ? [csrfTransport] : []),
		...(features.operations ? [calls] : []),
		...(features.segment ? [segment] : []),
		...Object.entries(encoders)
			.filter(([name]) => features.encoders.has(name))
			.map(([, text]) => text),
		...(features.query ? [query] : []),
	]
		.map(source)
		.join('\n');
}

export type { SdkRuntimeFeatures };
