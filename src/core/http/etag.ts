import { Model } from '@getstrata/core/database/model';
import { PreconditionFailedError } from '@getstrata/core/errors/http';

import { inspectModelState } from '../database/modelAccess';

interface EtagVersioned {
	id?: number | string;
	updated_at?: Date | string | null;
	created_at?: Date | string | null;
}

/** Parse an explicit entrypoint value; omission retains the enabled default. */
function isEtagEnabled(value?: string): boolean {
	return value !== 'false';
}

function entityTagDigest(text: string | undefined): string {
	return `"${Bun.CryptoHasher.hash('sha256', text ?? '', 'base64url')}"`;
}

/** A weak tag for JSON text that the caller has already serialized. */
function etagFromJsonText(text: string | undefined): string {
	return `W/${entityTagDigest(text)}`;
}

function computeEtagFromJson(data: unknown): string {
	return etagFromJsonText(JSON.stringify(data));
}

/** Sort object keys so database driver property order never changes a row tag. */
function modelEtagValue(_key: string, value: unknown): unknown {
	if (typeof value === 'bigint') {
		return value.toString();
	}

	if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
		return Object.fromEntries(
			Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
		);
	}

	return value;
}

/** A strong tag for a stable, row-only representation. */
function etagFromModel(model: unknown): string {
	const row = model instanceof Model ? inspectModelState(model).attributes : model;

	return entityTagDigest(JSON.stringify(row, modelEtagValue));
}

function etagFromResource<T extends EtagVersioned>(resource: T): string {
	return etagFromModel(resource);
}

// RFC 9110 §§5.6.1 and 8.8.3. Commas and backslashes are legal opaque-tag bytes.
const ENTITY_TAG = /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/;

function trimOws(value: string): string {
	return value.replace(/^[ \t]+|[ \t]+$/g, '');
}

function etagValuesMatch(
	left: string,
	right: string,
	comparison: 'strong' | 'weak' = 'strong',
): boolean {
	const a = trimOws(left);

	const b = trimOws(right);

	if (!ENTITY_TAG.test(a) || !ENTITY_TAG.test(b)) {
		return false;
	}

	if (comparison === 'weak') {
		return a.replace(/^W\//, '') === b.replace(/^W\//, '');
	}

	return a.startsWith('"') && a === b;
}

function parseEtagList(header: string): '*' | string[] {
	if (trimOws(header) === '*') {
		return '*';
	}

	const tags: string[] = [];

	let start = 0;

	let quoted = false;

	for (let index = 0; index <= header.length; index++) {
		const character = header[index];

		if (character === '"') {
			quoted = !quoted;
		} else if (character === undefined || (character === ',' && !quoted)) {
			const tag = trimOws(header.slice(start, index));

			if (tag) {
				if (!ENTITY_TAG.test(tag)) {
					return [];
				}

				tags.push(tag);
			}

			start = index + 1;
		}
	}

	return tags;
}

function matchesRequestHeader(
	request: Request,
	headerName: 'if-match' | 'if-none-match',
	etag: string | null,
): boolean {
	const header = request.headers.get(headerName);

	if (header === null || etag === null || !ENTITY_TAG.test(trimOws(etag))) {
		return false;
	}

	const candidates = parseEtagList(header);

	return (
		candidates === '*' ||
		candidates.some((tag) =>
			etagValuesMatch(tag, etag, headerName === 'if-match' ? 'strong' : 'weak'),
		)
	);
}

function ifNoneMatchSatisfied(request: Request, etag: string | null): boolean {
	return matchesRequestHeader(request, 'if-none-match', etag);
}

function ifMatchSatisfied(request: Request, etag: string | null): boolean {
	return matchesRequestHeader(request, 'if-match', etag);
}

function assertIfMatch(
	request: Request,
	etag: string | null,
	options: { required?: boolean } = {},
): void {
	if (!request.headers.has('if-match')) {
		if (options.required) {
			throw new PreconditionFailedError('If-Match header is required.');
		}

		return;
	}

	if (!ifMatchSatisfied(request, etag)) {
		throw new PreconditionFailedError('Resource ETag does not match If-Match.');
	}
}

function isHtmlResponse(headers: Headers): boolean {
	return headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() === 'text/html';
}

function applyEtagHeaders(headers: Headers, etag: string): Headers {
	const next = new Headers(headers);

	const vary = new Set(
		next
			.get('Vary')
			?.split(',')
			.map((field) => field.trim().toLowerCase()),
	);

	next.set('ETag', etag);

	if (!next.has('Cache-Control') && !isHtmlResponse(next)) {
		next.set('Cache-Control', 'private, must-revalidate');
	}

	if (!vary.has('*')) {
		for (const field of ['Authorization', 'X-Tenant-Id']) {
			if (!vary.has(field.toLowerCase())) {
				next.append('Vary', field);
			}
		}
	}

	return next;
}

function notModifiedResponse(etag: string, previous = new Headers()): Response {
	const headers = applyEtagHeaders(previous, etag);

	// A 304 has no message content; retain cache, middleware and application response metadata.
	for (const field of ['Content-Length', 'Content-Range', 'Transfer-Encoding']) {
		headers.delete(field);
	}

	return new Response(null, { status: 304, headers });
}

function applyConditionalGet(
	request: Request,
	response: Response,
	etag: string,
	policy?: Readonly<{ etagEnabled: boolean }>,
): Response {
	const enabled = policy === undefined ? isEtagEnabled() : policy.etagEnabled;

	if (typeof enabled !== 'boolean') {
		throw new TypeError('Conditional GET requires a boolean ETag policy.');
	}

	if (!enabled || response.status !== 200 || !['GET', 'HEAD'].includes(request.method)) {
		return response;
	}

	const validator = response.headers.get('etag') ?? etag;

	if (!ENTITY_TAG.test(trimOws(validator))) {
		return response;
	}

	const failed = request.headers.has('if-match') && !ifMatchSatisfied(request, validator);

	const unchanged = !failed && ifNoneMatchSatisfied(request, validator);

	if (failed || unchanged || request.method === 'HEAD') {
		void response.body?.cancel().catch(() => undefined);
	}

	if (failed) {
		throw new PreconditionFailedError('Resource ETag does not match If-Match.');
	}

	if (unchanged) {
		return notModifiedResponse(validator, response.headers);
	}

	return new Response(request.method === 'HEAD' ? null : response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: applyEtagHeaders(response.headers, validator),
	});
}

export type { EtagVersioned };
export {
	applyConditionalGet,
	assertIfMatch,
	computeEtagFromJson,
	etagFromJsonText,
	etagFromModel,
	etagFromResource,
	etagValuesMatch,
	ifMatchSatisfied,
	ifNoneMatchSatisfied,
	isEtagEnabled,
	notModifiedResponse,
};
