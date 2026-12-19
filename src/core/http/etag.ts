import { Model } from '@getstrata/core/database/model';
import { PreconditionFailedError } from '@getstrata/core/errors/http';

import { nonCryptographicDigest } from '../crypto/nonCryptographicHash.ts';

interface EtagVersioned {
	id?: number | string;
	updated_at?: Date | string | null;
	created_at?: Date | string | null;
}

/** Parse an explicit entrypoint value; omission retains the enabled default. */
function isEtagEnabled(value?: string): boolean {
	return value !== 'false';
}

function formatWeakEtag(digest: string): string {
	return `W/"${digest}"`;
}

function computeEtagFromJson(data: unknown): string {
	const digest = nonCryptographicDigest(JSON.stringify(data)).slice(0, 32);

	return formatWeakEtag(digest);
}

function versionedEtag(id: unknown, updatedAt: unknown, createdAt: unknown): string {
	const version = updatedAt ?? createdAt ?? '';

	const versionText =
		version instanceof Date ? version.toISOString() : version ? String(version) : '0';

	const digest = nonCryptographicDigest(`${String(id ?? '0')}:${versionText}`).slice(0, 32);

	return formatWeakEtag(digest);
}

function etagFromResource(resource: EtagVersioned): string {
	return versionedEtag(resource.id, resource.updated_at, resource.created_at);
}

/** Sort object keys so database driver property order never changes a model's ETag. */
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

/** Model ETags represent the loaded row, including its version fields when present. */
function etagFromModel(model: unknown): string {
	if (model instanceof Model) {
		const data = JSON.stringify([model.id, model.toObject()], modelEtagValue);

		return formatWeakEtag(nonCryptographicDigest(data).slice(0, 32));
	}

	if ((typeof model !== 'object' && typeof model !== 'function') || model === null) {
		return versionedEtag(undefined, undefined, undefined);
	}

	return versionedEtag(
		'id' in model ? model.id : undefined,
		'updated_at' in model ? model.updated_at : undefined,
		'created_at' in model ? model.created_at : undefined,
	);
}

function normalizeEtag(value: string): string {
	return value.trim();
}

function etagValuesMatch(left: string, right: string): boolean {
	return normalizeEtag(left) === normalizeEtag(right);
}

function parseEtagList(header: string): string[] {
	return header
		.split(',')
		.map((value) => normalizeEtag(value))
		.filter(Boolean);
}

function ifNoneMatchSatisfied(request: Request, etag: string): boolean {
	const header = request.headers.get('if-none-match');

	if (!header) {
		return false;
	}

	if (header.trim() === '*') {
		return true;
	}

	return parseEtagList(header).some((candidate) => etagValuesMatch(candidate, etag));
}

function ifMatchSatisfied(request: Request, etag: string): boolean {
	const header = request.headers.get('if-match');

	if (!header) {
		return false;
	}

	if (header.trim() === '*') {
		return true;
	}

	return parseEtagList(header).some((candidate) => etagValuesMatch(candidate, etag));
}

function assertIfMatch(request: Request, etag: string, options: { required?: boolean } = {}): void {
	const header = request.headers.get('if-match');

	if (!header) {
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
	const applied = applyEtagHeaders(previous, etag);

	const headers = new Headers();

	const fields = ['Cache-Control', 'Content-Location', 'Date', 'ETag', 'Expires', 'Vary'];

	if (isHtmlResponse(applied)) {
		// The outer cache middleware uses this metadata to apply its HTML policy to a 304.
		fields.push('Content-Type');
	}

	for (const field of fields) {
		const value = applied.get(field);

		if (value !== null) {
			headers.set(field, value);
		}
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

	if (!enabled) {
		return response;
	}

	if (ifNoneMatchSatisfied(request, etag)) {
		return notModifiedResponse(etag, response.headers);
	}

	const headers = applyEtagHeaders(new Headers(response.headers), etag);

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export type { EtagVersioned };
export {
	applyConditionalGet,
	assertIfMatch,
	computeEtagFromJson,
	etagFromModel,
	etagFromResource,
	etagValuesMatch,
	ifMatchSatisfied,
	ifNoneMatchSatisfied,
	isEtagEnabled,
	notModifiedResponse,
};
