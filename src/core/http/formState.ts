/**
 * What a browser form post leaves for the page it came from: a refused post is answered with a
 * redirect to that page, and the errors and old input travel there in one encrypted, short-lived
 * cookie that only the same visitor, in the same workspace, on that page, can use.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { currentAuthUser } from '../auth/authContext';
import { ValidationError } from '../errors/http';
import { visitorText } from '../language/language';
import { browserCookieName, purposeKey } from '../security/purposeKey';
import { currentTenant } from '../tenant/tenantContext';

import { requestPrefersJson } from './contentNegotiation';
import { readRequestCookie } from './cookies';
import type { FlashSessionOptions } from './flashSession';
import { currentRequestMeta, requestMethod } from './requestMetaContext';
import { normalizeFieldErrors } from './validationFields';

const TTL_SECONDS = 60;

/** The whole `Set-Cookie` header stays under what proxies and browsers accept. */
const MAX_COOKIE_BYTES = 3000;

const IV_BYTES = 12;

const TAG_BYTES = 16;

/**
 * A longer value is dropped before the first seal, even one that would compress to fit: no time
 * is spent compressing input of any size for a cookie of a few KB.
 */
const MAX_VALUE_LENGTH = 4096;

const TOO_LONG = 'This was too long to keep. Please enter it again.';

/** A word of a field name that is secret wherever it stands. */
const SECRET_WORD =
	/password|passwd|passphrase|passcode|secrets?$|^(?:pwd|otp|totp|cvc|cvv|ssn|(?:api|access|private|secret)keys?)$/;

/** Secret as one word or as neighbouring words: `api_key`, `apiKey` and `apikey` are one. */
const SECRET_PHRASE =
	/^(?:(?:api|access|private|secret|encryption|signing)keys?|pass(?:word|phrase|code)s?|(?:api|access|refresh|auth)tokens|tokenvalue|creditcard(?:number)?|cardnumber|cardno|ccnumber|(?:mfa|otp|sms|auth|verification|backup|recovery|security|twofactor|onetime)codes?|pin(?:code|number|confirm|confirmation)|(?:card|user|account|login|security|bank|atm|sim|current|new|old|confirm)pin)$/;

/** Secret only as the whole name: `map_pin` and `max_tokens` are not. */
const SECRET_NAME = /^(?:pin|tokens)$/;

/** The words of a field name, split at punctuation and capitals, without trailing digits. */
function words(name: string): string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.map((word) => word.replace(/(?<!\d)\d+$/, ''))
		.filter(Boolean);
}

function looksSecret(name: string): boolean {
	const parts = words(name);

	return (
		// `refresh_token`, not `tokens_used`.
		parts.at(-1)?.endsWith('token') === true ||
		SECRET_NAME.test(parts.join(' ')) ||
		parts.some(
			(word, index) =>
				SECRET_WORD.test(word) ||
				[1, 2, 3].some((size) => SECRET_PHRASE.test(parts.slice(index, index + size).join(''))),
		)
	);
}

type OldInput = Record<string, string | string[]>;

interface FormState {
	/** The verb and path of the refused post: a page gives them to the one form they belong to. */
	readonly posted: { readonly verb: string; readonly action: string };
	readonly errors: Record<string, string[]>;
	/** The fields that were kept; an empty list for one the form posted nothing for. */
	readonly old: OldInput;
}

interface FormRequestOptions {
	readonly flash: FlashSessionOptions;
	/** Whether a page of this origin is a page of this application. */
	acceptsOrigin(request: Request, origin: string): boolean;
}

/** The input class of the route, as far as old input needs it. */
interface FormInput {
	readonly schema?: unknown;
	/** Fields, besides passwords, secrets, tokens and one-time codes, never sent back. */
	readonly sensitive?: readonly string[];
}

interface Sealed extends FormState {
	/** The path and query of the page that shows the errors. */
	readonly page: string;
	readonly user: number | string | null;
	readonly workspace: number | null;
	readonly expires: number;
}

const submitted = new WeakMap<Request, ReadonlyArray<readonly [string, unknown]>>();

/** What one request's refused post leaves, noted where the handler ran. */
type RefusedPost = FormState &
	Pick<Sealed, 'user' | 'workspace'> & { readonly error: ValidationError };

/** Keep the values a form posted, which the handler cannot read a second time. */
function recordSubmittedForm(
	request: Request,
	entries: Iterable<readonly [string, unknown]>,
): void {
	submitted.set(request, [...entries]);
}

function isFormContent(request: Request): boolean {
	const type = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();

	return type === 'application/x-www-form-urlencoded' || type === 'multipart/form-data';
}

function declaredFields(input: FormInput): ReadonlySet<string> {
	const properties: unknown = Reflect.get(Object(input.schema), 'properties');

	return new Set(Object.keys(Object(properties)));
}

/** The declared, ordinary text fields of a post; never a file. */
function oldInput(request: Request, input: FormInput | undefined): OldInput {
	if (!input) {
		return {};
	}

	const declared = declaredFields(input);

	const sensitive = new Set(input.sensitive?.map((name) => name.toLowerCase()));

	const values = new Map<string, string[]>();

	const lists = new Set<string>();

	const files = new Set<string>();

	const kept = (name: string) => !sensitive.has(name.toLowerCase()) && !looksSecret(name);

	for (const [posted, value] of submitted.get(request) ?? []) {
		const list = posted.endsWith('[]') && !declared.has(posted);

		const name = list ? posted.slice(0, -2) : posted;

		if (!declared.has(name) || !kept(name)) {
			continue;
		}

		if (typeof value !== 'string') {
			files.add(name);
			continue;
		}

		values.set(name, [...(values.get(name) ?? []), value]);

		if (list) {
			lists.add(name);
		}
	}

	// An unticked box posts nothing, which is not the same as a field that was not kept.
	for (const name of declared) {
		if (kept(name) && !files.has(name) && !values.has(name)) {
			values.set(name, []);
			lists.add(name);
		}
	}

	return Object.fromEntries(
		[...values].map(([name, all]) => {
			const [first = ''] = all;

			return [name, all.length > 1 || lists.has(name) ? all : first];
		}),
	);
}

/**
 * Whose refusal it is. A page that serves a non-member as a guest still knows who is signed in,
 * so it reads what the same account posted to an `account` route.
 */
function visitor() {
	const user = currentAuthUser() ?? currentRequestMeta().presentation?.user;

	return { user: user?.id ?? null, workspace: currentTenant()?.id ?? null };
}

/**
 * Note what a refused form post should show, for the boundary that answers it. Call it where the
 * request's visitor and workspace are still established; the boundary is outside them.
 */
function recordFormFailure(error: unknown, request: Request, input?: FormInput): void {
	if (!(error instanceof ValidationError) || !isFormContent(request)) {
		return;
	}

	// The receipt of this request: the boundary outside reads the same one.
	const receipt = currentRequestMeta().transport;

	if (!receipt) {
		return;
	}

	const errors = normalizeFieldErrors(error.details);

	receipt.refusedPost = {
		error,
		posted: { verb: requestMethod(request), action: new URL(request.url).pathname },
		errors: Object.keys(errors).length ? errors : { form: [visitorText(error.message)] },
		old: oldInput(request, input),
		...visitor(),
	};
}

/** The path and query of the page a request came from, when it is a page of this application. */
function sourcePage(request: Request): string | undefined {
	const forms = currentRequestMeta().forms;

	const referer = request.headers.get('referer');

	if (!forms || !referer || !URL.canParse(referer)) {
		return undefined;
	}

	const url = new URL(referer);

	// A path that begins with two slashes is read as another host by the browser.
	return forms.acceptsOrigin(request, url.origin) && !url.pathname.startsWith('//')
		? `${url.pathname}${url.search}`
		: undefined;
}

function formCookie(options: FlashSessionOptions, value: string, maxAge: number): string {
	const name = browserCookieName(`${options.cookieName}_form`, options.production);

	const secure = options.production ? '; Secure' : '';

	return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function seal(sealed: Sealed, options: FlashSessionOptions): string {
	const iv = randomBytes(IV_BYTES);

	const cipher = createCipheriv('aes-256-gcm', purposeKey(options.secret, 'form'), iv);

	const body = Bun.deflateSync(Buffer.from(JSON.stringify(sealed)));

	return Buffer.concat([iv, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString(
		'base64url',
	);
}

/** Only this application wrote what decrypts, so its shape needs no second check. */
function open(value: string, options: FlashSessionOptions): Sealed | undefined {
	const bytes = Buffer.from(value, 'base64url');

	if (bytes.length <= IV_BYTES + TAG_BYTES) {
		return undefined;
	}

	try {
		const decipher = createDecipheriv(
			'aes-256-gcm',
			purposeKey(options.secret, 'form'),
			bytes.subarray(0, IV_BYTES),
			{ authTagLength: TAG_BYTES },
		);

		decipher.setAuthTag(bytes.subarray(-TAG_BYTES));

		const body = Buffer.concat([
			decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)),
			decipher.final(),
		]);

		return JSON.parse(Buffer.from(Bun.inflateSync(body)).toString('utf8'));
	} catch {
		return undefined;
	}
}

/** The errors a redirect carries back to its form, read from the cookies it sets. */
function refusedFormErrors(
	setCookies: readonly string[],
	options: FlashSessionOptions,
): FormState['errors'] | undefined {
	const prefix = `${browserCookieName(`${options.cookieName}_form`, options.production)}=`;

	const header = setCookies.find((cookie) => cookie.startsWith(prefix));

	const [value = ''] = header?.slice(prefix.length).split(';') ?? [];

	return open(value, options)?.errors;
}

/** The cookie within its size, without the longest values that do not fit; errors always stay. */
function fittedCookie(sealed: Sealed, options: FlashSessionOptions): string | undefined {
	const old = { ...sealed.old };

	const errors = { ...sealed.errors };

	const size = (name: string) => JSON.stringify(old[name]).length;

	const drop = (name: string) => {
		delete old[name];
		errors[name] = [...(errors[name] ?? []), visitorText(TOO_LONG)];
	};

	Object.keys(old)
		.filter((name) => size(name) > MAX_VALUE_LENGTH)
		.forEach(drop);

	for (;;) {
		const header = formCookie(options, seal({ ...sealed, old, errors }, options), TTL_SECONDS);

		if (header.length <= MAX_COOKIE_BYTES) {
			return header;
		}

		const [longest] = Object.keys(old).sort((left, right) => size(right) - size(left));

		if (longest === undefined) {
			return undefined;
		}

		drop(longest);
	}
}

/**
 * The redirect that answers a refused form post: back to the page it came from. Without such a
 * page, or for a client that asked for JSON, the caller answers as for any refusal.
 */
function formFailureResponse(error: unknown, request: Request): Response | undefined {
	const forms = currentRequestMeta().forms;

	const failure = currentRequestMeta().transport?.refusedPost;

	const page =
		failure?.error === error && !requestPrefersJson(request) ? sourcePage(request) : undefined;

	if (!forms || !failure || page === undefined) {
		return undefined;
	}

	const { error: _refusal, ...state } = failure;

	const cookie = fittedCookie(
		{ ...state, page, expires: Date.now() + TTL_SECONDS * 1000 },
		forms.flash,
	);

	return cookie === undefined
		? undefined
		: new Response(null, {
				status: 303,
				headers: { location: page, 'set-cookie': cookie, 'cache-control': 'no-store' },
			});
}

/**
 * What the last post from this page left for it, if this request is the visitor's HTML read of
 * it. `consume` is the header that removes the cookie, for the response that shows the state.
 */
function readFormState(request: Request): { state: FormState; consume: string } | undefined {
	const forms = currentRequestMeta().forms;

	if (!forms || request.method !== 'GET' || requestPrefersJson(request)) {
		return undefined;
	}

	const name = browserCookieName(`${forms.flash.cookieName}_form`, forms.flash.production);

	const value = readRequestCookie(request, name);

	const sealed = value ? open(value, forms.flash) : undefined;

	const url = new URL(request.url);

	const { user, workspace } = visitor();

	if (
		!sealed ||
		sealed.expires < Date.now() ||
		sealed.page !== `${url.pathname}${url.search}` ||
		sealed.user !== user ||
		sealed.workspace !== workspace
	) {
		return undefined;
	}

	const { posted, errors, old } = sealed;

	return { state: { posted, errors, old }, consume: formCookie(forms.flash, '', 0) };
}

export type { FormRequestOptions, FormState, RefusedPost };
export {
	declaredFields,
	formFailureResponse,
	readFormState,
	recordFormFailure,
	recordSubmittedForm,
	refusedFormErrors,
	sourcePage,
};
