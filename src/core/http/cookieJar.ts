import { createHmac, timingSafeEqual } from 'node:crypto';

import { isProductionEnv } from '../runtime/appEnv';
import { appKeyPrefix, requireConfiguredSecret } from '../runtime/appKeyPrefix';
import { browserCookieName, purposeKey } from '../security/purposeKey';

import { readRequestCookie } from './cookies';

/** Browsers keep no larger cookie, name, value and attributes together. */
const MAX_COOKIE_BYTES = 4096;

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface CookieJarOptions {
	/** Keeps these cookies apart from the framework's own and from another application's. */
	readonly prefix: string;
	/** Absent in production without SESSION_SECRET: a signed cookie then cannot be used. */
	readonly secret?: string;
	readonly production: boolean;
}

export interface CookieSettings {
	/** Seconds the cookie lasts; without it, until the browser closes. */
	readonly maxAge?: number;
	/** `false` stores the value as it is: the visitor can then change it. */
	readonly signed?: boolean;
	/** `false` lets scripts of the page read it. */
	readonly httpOnly?: boolean;
	readonly sameSite?: 'lax' | 'strict';
}

/** The application's own cookies, as a handler reads and writes them. */
export interface Cookies {
	/** `undefined` for a cookie that is missing, expired or not signed by this application. */
	get(name: string, options?: { readonly signed?: boolean }): string | undefined;
	set(name: string, value: string, settings?: CookieSettings): void;
	delete(name: string): void;
}

export function cookieJarOptionsFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): CookieJarOptions {
	const production = isProductionEnv(env);

	const keys = ['SESSION_SECRET', 'OAUTH_STATE_SECRET'];

	const configured = keys.some((key) => env[key]?.trim());

	return Object.freeze({
		prefix: appKeyPrefix(env),
		...(configured || !production
			? { secret: requireConfiguredSecret(keys, 'cookie-secret', env) }
			: {}),
		production,
	});
}

interface Written {
	/** `undefined` once deleted. */
	readonly value: string | undefined;
	readonly signed: boolean;
	readonly header: string;
}

/** The cookies of one request, and those its response is to set. */
export class CookieJar implements Cookies {
	readonly #written = new Map<string, Written>();

	#personal = false;

	#sent = false;

	/** `scope` is the workspace: a signed value is not accepted in another one. */
	constructor(
		private readonly request: Request,
		private readonly options: CookieJarOptions,
		private readonly scope: string,
	) {}

	get(name: string, { signed = true }: { readonly signed?: boolean } = {}): string | undefined {
		const browserName = this.#browserName(name);

		const written = this.#written.get(name);

		if (written) {
			return written.signed === signed ? written.value : undefined;
		}

		const raw = readRequestCookie(this.request, browserName);

		// The answer depends on the visitor's cookies, present or not.
		this.#personal = true;

		if (raw === null) {
			return undefined;
		}

		return signed ? this.#open(name, raw) : raw;
	}

	set(name: string, value: string, settings: CookieSettings = {}): void {
		const { maxAge, signed = true } = settings;

		if (typeof value !== 'string') {
			throw new TypeError(`Cookie "${name}" takes a string: encode other values yourself.`);
		}

		if (maxAge !== undefined && !(Number.isSafeInteger(maxAge) && maxAge > 0)) {
			throw new TypeError(`Cookie "${name}": maxAge is a whole number of seconds above 0.`);
		}

		const stored = signed ? this.#seal(name, value, maxAge) : value;

		const header = this.#header(name, encodeURIComponent(stored), maxAge, settings);

		if (Buffer.byteLength(header) > MAX_COOKIE_BYTES) {
			throw new RangeError(`Cookie "${name}" is too large: keep an id here and the data stored.`);
		}

		this.#write(name, { value, signed, header });
	}

	delete(name: string): void {
		this.#write(name, { value: undefined, signed: true, header: this.#header(name, '', 0) });
	}

	/** The response with these cookies. One that carries or asked for them is for this visitor only. */
	apply(response: Response): Response {
		this.#sent = true;

		if (!this.#personal && this.#written.size === 0) {
			return response;
		}

		const headers = new Headers(response.headers);

		for (const { header } of this.#written.values()) {
			headers.append('set-cookie', header);
		}

		if (!/\b(private|no-store)\b/i.test(headers.get('cache-control') ?? '')) {
			headers.set('cache-control', 'private, no-store');
		}

		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}

	#write(name: string, written: Written): void {
		if (this.#sent) {
			throw new TypeError(`Cookie "${name}" was written after the response was sent.`);
		}

		this.#written.set(name, written);
	}

	#browserName(name: string): string {
		if (!NAME.test(name) || name.startsWith('__') || name.startsWith(`${this.options.prefix}_`)) {
			throw new TypeError(
				`Cookie name "${name}" is not usable: 1 to 64 letters, digits, "_" or "-", not starting with "__" or "${this.options.prefix}_".`,
			);
		}

		return browserCookieName(`${this.options.prefix}_c_${name}`, this.options.production);
	}

	#header(
		name: string,
		value: string,
		maxAge: number | undefined,
		{ httpOnly = true, sameSite = 'lax' }: CookieSettings = {},
	): string {
		return [
			`${this.#browserName(name)}=${value}`,
			'Path=/',
			...(httpOnly ? ['HttpOnly'] : []),
			`SameSite=${sameSite === 'strict' ? 'Strict' : 'Lax'}`,
			...(maxAge === undefined ? [] : [`Max-Age=${maxAge}`]),
			...(this.options.production ? ['Secure'] : []),
		].join('; ');
	}

	#mac(name: string, expires: string, payload: string): Buffer {
		const { secret } = this.options;

		if (!secret) {
			throw new TypeError('Signed cookies need SESSION_SECRET.');
		}

		return Buffer.from(
			createHmac('sha256', purposeKey(secret, 'cookie'))
				.update(JSON.stringify([this.options.prefix, this.scope, name, expires, payload]))
				.digest('base64url'),
		);
	}

	/** `c1.<expiry, or 0>.<value>.<signature>` */
	#seal(name: string, value: string, maxAge: number | undefined): string {
		const expires = String(maxAge === undefined ? 0 : Date.now() + maxAge * 1000);

		const payload = Buffer.from(value, 'utf8').toString('base64url');

		return `c1.${expires}.${payload}.${this.#mac(name, expires, payload).toString()}`;
	}

	#open(name: string, stored: string): string | undefined {
		const [version, expires, payload, signature, ...rest] = stored.split('.');

		if (version !== 'c1' || !expires || payload === undefined || !signature || rest.length) {
			return undefined;
		}

		const expected = this.#mac(name, expires, payload);

		const actual = Buffer.from(signature);

		if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
			return undefined;
		}

		if (expires !== '0' && Date.now() >= Number(expires)) {
			return undefined;
		}

		return Buffer.from(payload, 'base64url').toString('utf8');
	}
}
