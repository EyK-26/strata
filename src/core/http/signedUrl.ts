import { createHmac } from 'node:crypto';

import { ForbiddenError } from '../errors/http';
import { requireSigningKey } from '../runtime/appKeyPrefix';
import { purposeKey } from '../security/purposeKey';
import { timingSafeCompareString } from '../security/timingSafeCompare';
import { currentWorkspaceId } from '../workspace/workspaceContext';

import type { Middleware } from './middleware';
import { currentRequestMeta, requestMethod } from './requestMetaContext';

function normalizeSignedPath(path: string): string {
	const trimmed = path.trim();

	if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
		throw new Error('Signed URLs must use a same-origin absolute path.');
	}

	if (trimmed.includes('://')) {
		throw new Error('Signed URLs must use a same-origin absolute path.');
	}

	return trimmed;
}

/** A listed page with the request's own route parameters; null when the route lacks one. */
function pageOfRequest(path: string, request: Request): string | null {
	const params = Object(Reflect.get(request, 'params'));

	let complete = true;

	const filled = path.replace(/(?<=\/):([a-zA-Z_]\w*)/g, (_, name: string) => {
		const value: unknown = Reflect.get(params, name);

		complete &&= typeof value === 'string' && value !== '';

		return encodeURIComponent(String(value));
	});

	return complete ? filled : null;
}

function sortedQueryString(params: URLSearchParams): string {
	const entries = [...params.entries()]
		.filter(([key]) => key !== 'signature')
		.sort(([left], [right]) => left.localeCompare(right));

	return new URLSearchParams(entries).toString();
}

/** What a link is bound to besides its path and query. */
interface SignedUrlBinding {
	/** The workspace it was made in, in an application with workspaces. */
	readonly workspace?: number | undefined;
	/** The method of the route it was made for, `GET` by default; `HEAD` counts as `GET`. */
	readonly method?: string | undefined;
}

/** Query keys a link's own parts, and form posts, use. */
const RESERVED_QUERY_KEYS = new Set(['signature', 'expires', '_method']);

/** The query of a link: every value is a string or a finite number. */
function queryParameters(query: Readonly<Record<string, string | number>>): URLSearchParams {
	const params = new URLSearchParams();

	for (const [key, value] of Object.entries(query)) {
		if (typeof value === 'number' ? !Number.isFinite(value) : typeof value !== 'string') {
			throw new Error(`URL query "${key}" needs a string or a finite number.`);
		}

		params.set(key, String(value));
	}

	return params;
}

function signCanonicalPayload(
	path: string,
	query: string,
	secret: string,
	{ workspace, method = 'GET' }: SignedUrlBinding,
): string {
	const verb = method === 'HEAD' ? 'GET' : method;

	const scope = workspace === undefined ? '' : `\n${workspace}`;

	return createHmac('sha256', purposeKey(requireSigningKey(secret, 'signed URL'), 'signed-url'))
		.update(`${verb}\n${path}\n${query}${scope}`)
		.digest('hex');
}

function buildSignedSearchParams(
	path: string,
	query: Readonly<Record<string, string | number>> = {},
	expiresAt: number,
	secret: string,
	binding: SignedUrlBinding,
): URLSearchParams {
	const reserved = Object.keys(query).find((key) => RESERVED_QUERY_KEYS.has(key));

	if (reserved !== undefined) {
		throw new Error(`A signed URL sets "${reserved}" itself; leave it out of the query.`);
	}

	const params = queryParameters(query);

	params.set('expires', String(expiresAt));

	params.set('signature', signCanonicalPayload(path, sortedQueryString(params), secret, binding));

	return params;
}

function temporarySignedUrl(
	path: string,
	expiresInSeconds: number,
	query: Readonly<Record<string, string | number>> = {},
	secret: string,
	binding: SignedUrlBinding = {},
): string {
	if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0) {
		throw new Error('Signed URL expiry must be a positive integer number of seconds.');
	}

	const normalizedPath = normalizeSignedPath(path);

	const expiresAt = Math.floor(Date.now() / 1000) + expiresInSeconds;

	if (!Number.isSafeInteger(expiresAt)) {
		throw new Error('Signed URL expiry is outside the supported range.');
	}

	const params = buildSignedSearchParams(normalizedPath, query, expiresAt, secret, binding);

	return `${normalizedPath}?${params.toString()}`;
}

function absoluteTemporarySignedUrl(
	path: string,
	expiresInSeconds: number,
	query: Readonly<Record<string, string | number>> = {},
	origin: string,
	secret: string,
	binding: SignedUrlBinding = {},
): string {
	const signed = temporarySignedUrl(path, expiresInSeconds, query, secret, binding);

	return `${origin.replace(/\/$/, '')}${signed}`;
}

function readSignedRequestUrl(input: Request | URL | string): URL {
	if (input instanceof URL) {
		return input;
	}

	if (typeof input === 'string') {
		return new URL(input, 'http://signed-url.invalid');
	}

	return new URL(input.url);
}

function hasValidSignature(
	input: Request | URL | string,
	secret: string,
	{ workspace, method }: SignedUrlBinding = {},
): boolean {
	const url = readSignedRequestUrl(input);

	const signature = url.searchParams.get('signature');

	if (!signature) {
		return false;
	}

	const expires = url.searchParams.get('expires');

	if (!expires || !/^[1-9]\d*$/.test(expires)) {
		return false;
	}

	const expiresAt = Number(expires);

	if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) {
		return false;
	}

	const query = sortedQueryString(url.searchParams);

	const expected = signCanonicalPayload(url.pathname, query, secret, {
		workspace,
		method: method ?? (input instanceof Request ? requestMethod(input) : 'GET'),
	});

	return timingSafeCompareString(signature, expected);
}

function assertValidSignature(
	input: Request | URL | string,
	secret: string,
	binding: SignedUrlBinding = {},
): void {
	if (!hasValidSignature(input, secret, binding)) {
		throw new ForbiddenError('Invalid or expired signed URL.');
	}
}

function createValidateSignatureMiddleware(options: {
	readonly secret: string;
	/**
	 * Pages whose `GET` links the route accepts besides a link of its own. A `:name` in one is
	 * the request's route parameter of that name.
	 */
	readonly alternatePaths?: readonly string[];
	/** Check the signature against the workspace the request was resolved to. */
	readonly workspaceBound?: boolean;
}): Middleware {
	const secret = requireSigningKey(options?.secret, 'signed URL');

	const paths = options.alternatePaths?.map(normalizeSignedPath) ?? [];

	return async (request, next) => {
		const url = new URL(request.url);

		// A form posts to the link with `?_method=` naming the route; the link was made without it.
		if (currentRequestMeta().formMethod) {
			url.searchParams.delete('_method');
		}

		const workspace = options.workspaceBound ? currentWorkspaceId() : undefined;

		if (
			!hasValidSignature(url, secret, { workspace, method: requestMethod(request) }) &&
			!paths.some((path) => {
				const page = pageOfRequest(path, request);

				if (page === null) {
					return false;
				}

				url.pathname = page;

				return hasValidSignature(url, secret, { workspace, method: 'GET' });
			})
		) {
			throw new ForbiddenError('Invalid or expired signed URL.');
		}

		return await next();
	};
}

export type { SignedUrlBinding };
export {
	absoluteTemporarySignedUrl,
	assertValidSignature,
	createValidateSignatureMiddleware,
	hasValidSignature,
	queryParameters,
	temporarySignedUrl,
};
