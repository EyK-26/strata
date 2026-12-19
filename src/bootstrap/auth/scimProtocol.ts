import { createHash } from 'node:crypto';

export const SCIM_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';

export const SCIM_ENTERPRISE = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User';

export const SCIM_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';

export const SCIM_PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

export const SCIM_LIMIT = 200;

const EMAIL =
	/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/u;

const NAME_FIELDS = [
	'formatted',
	'familyName',
	'givenName',
	'middleName',
	'honorificPrefix',
	'honorificSuffix',
] as const;

const OPTIONAL_FIELDS = new Set(
	[
		'userType',
		'title',
		'preferredLanguage',
		'locale',
		'timezone',
		'profileUrl',
		'nickName',
		'phoneNumbers',
		'addresses',
		'ims',
		'photos',
		'entitlements',
		'roles',
		'x509Certificates',
		'groups',
	].map((name) => name.toLowerCase()),
);

type NameField = (typeof NAME_FIELDS)[number];

export type ScimName = Partial<Record<NameField, string>>;

export type ScimProfile = {
	userName: string;
	email: string;
	emailType: string | null;
	name: ScimName;
	displayName: string | null;
	externalId: string | null;
	active: boolean;
};

export class ScimProblem extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly scimType?: string,
	) {
		super(message);
	}
}

export function scimJson(body: unknown, status = 200, headers?: Record<string, string>): Response {
	const responseHeaders = new Headers(headers);

	responseHeaders.set('content-type', 'application/scim+json');
	responseHeaders.set('cache-control', 'no-store');

	return Response.json(body, { status, headers: responseHeaders });
}

export function scimError(
	status: number,
	detail: string,
	scimType?: string,
	headers?: Record<string, string>,
): Response {
	return scimJson(
		{
			schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
			status: String(status),
			detail,
			...(scimType ? { scimType } : {}),
		},
		status,
		headers,
	);
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidValue(detail: string): never {
	throw new ScimProblem(400, detail, 'invalidValue');
}

function text(value: unknown, label: string, limit = 254): string {
	if (typeof value !== 'string' || value.length > limit || !value.trim() || /\p{Cc}/u.test(value)) {
		invalidValue(`${label} must be a non-empty string of at most ${limit} characters.`);
	}

	return value.trim();
}

function address(value: unknown): string {
	const email = text(value, 'Email').toLowerCase();

	if (!EMAIL.test(email)) {
		invalidValue('A valid primary email address is required.');
	}

	return email;
}

/** Entra may send strings for active; the only supported spellings are true and false. */
export function scimActive(value: unknown): boolean {
	if (typeof value === 'boolean') {
		return value;
	}

	if (typeof value === 'string') {
		const normalized = value.toLowerCase();

		if (normalized === 'true' || normalized === 'false') {
			return normalized === 'true';
		}
	}

	return invalidValue('active must be true or false.');
}

function emails(value: unknown): { email: string; emailType: string | null } | undefined {
	if (!Array.isArray(value) || value.length > 32) {
		invalidValue('emails must be an array of at most 32 entries.');
	}

	const entries = value.map((entry) => {
		if (!object(entry) || (entry.primary !== undefined && typeof entry.primary !== 'boolean')) {
			return invalidValue('Each email must contain a value and an optional boolean primary.');
		}

		return {
			email: address(entry.value),
			emailType: entry.type === undefined ? null : text(entry.type, 'Email type', 64).toLowerCase(),
			primary: entry.primary === true,
		};
	});

	const primary = entries.filter((entry) => entry.primary);

	if (primary.length > 1) {
		invalidValue('At most one email can be primary.');
	}

	return primary[0] ?? entries.find((entry) => entry.emailType === 'work') ?? entries[0];
}

function readName(value: unknown): ScimName {
	if (!object(value)) {
		invalidValue('name must be an object.');
	}

	const name: ScimName = {};

	for (const field of NAME_FIELDS) {
		if (value[field] !== undefined) {
			name[field] = text(value[field], `name.${field}`);
		}
	}

	return name;
}

export function scimDisplayName(profile: ScimProfile): string {
	return (
		profile.displayName ??
		profile.name.formatted ??
		([profile.name.givenName, profile.name.familyName].filter(Boolean).join(' ') ||
			profile.userName)
	);
}

export async function readScimBody(
	request: Request,
	schema: string,
): Promise<Record<string, unknown>> {
	const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();

	if (mediaType !== 'application/scim+json' && mediaType !== 'application/json') {
		throw new ScimProblem(415, 'Use application/scim+json or application/json.');
	}

	let body: unknown;

	try {
		body = await request.json();
	} catch {
		throw new ScimProblem(400, 'Invalid JSON body.', 'invalidSyntax');
	}

	if (
		!object(body) ||
		!Array.isArray(body.schemas) ||
		!body.schemas.includes(schema) ||
		!body.schemas.every((entry) => typeof entry === 'string')
	) {
		throw new ScimProblem(400, 'The applicable SCIM schema is required.', 'invalidSyntax');
	}

	return body;
}

export function readScimProfile(
	body: Record<string, unknown>,
	previous?: ScimProfile,
): ScimProfile {
	const userName = text(body.userName, 'userName');

	const selected = 'emails' in body ? emails(body.emails) : previous;

	return {
		userName,
		email: selected?.email ?? address(userName),
		emailType: selected?.emailType ?? null,
		name: 'name' in body ? readName(body.name) : (previous?.name ?? {}),
		displayName:
			'displayName' in body
				? text(body.displayName, 'displayName')
				: (previous?.displayName ?? null),
		externalId: 'externalId' in body ? text(body.externalId, 'externalId') : null,
		active: 'active' in body ? scimActive(body.active) : (previous?.active ?? true),
	};
}

function applyPatchPath(
	profile: ScimProfile,
	id: string,
	rawPath: string,
	value: unknown,
	operation: string,
): void {
	const path = rawPath.toLowerCase();

	const remove = operation === 'remove';

	if (path === 'id') {
		if (remove || value !== id) {
			throw new ScimProblem(400, 'id is read-only.', 'mutability');
		}

		return;
	}

	if (path === 'active' || path === 'username') {
		if (remove) {
			throw new ScimProblem(400, 'The attribute cannot be removed.', 'mutability');
		}

		if (path === 'active') {
			profile.active = scimActive(value);
		} else {
			profile.userName = text(value, 'userName');
		}

		return;
	}

	if (path === 'externalid') {
		profile.externalId = remove ? null : text(value, 'externalId');

		return;
	}

	if (path === 'displayname') {
		profile.displayName = remove ? null : text(value, 'displayName');

		return;
	}

	if (path === 'name') {
		profile.name = remove
			? {}
			: { ...(operation === 'add' ? profile.name : {}), ...readName(value) };

		return;
	}

	const namePart = NAME_FIELDS.find((part) => path === `name.${part.toLowerCase()}`);

	if (namePart !== undefined) {
		if (remove) {
			delete profile.name[namePart];
		} else {
			profile.name[namePart] = text(value, `name.${namePart}`);
		}

		return;
	}

	if (path === 'emails') {
		const selected = remove ? undefined : emails(value);

		profile.email = selected?.email ?? address(profile.userName);
		profile.emailType = selected?.emailType ?? null;

		return;
	}

	const filtered = /^emails\[\s*type\s+eq\s+"([a-z0-9_-]{1,64})"\s*\](\.value)?$/u.exec(path);

	if (filtered || path === 'emails.value') {
		const type = filtered?.[1];

		if (
			type &&
			type !== profile.emailType &&
			operation !== 'add' &&
			!(type === 'work' && profile.emailType === null)
		) {
			if (!remove) {
				throw new ScimProblem(400, 'No matching email needs replacement.', 'noTarget');
			}

			return;
		}

		const selected =
			filtered && !filtered[2] && !remove
				? emails(Array.isArray(value) ? value : [value])
				: undefined;

		profile.email = remove ? address(profile.userName) : (selected?.email ?? address(value));
		profile.emailType = remove ? null : (type ?? profile.emailType);

		return;
	}

	// Supported clients may send the RFC enterprise extension and unpersisted profile metadata.
	const root = path.split(/[.[]/u, 1)[0] ?? '';

	if (
		OPTIONAL_FIELDS.has(root) ||
		path === 'schemas' ||
		path === 'meta' ||
		path === SCIM_ENTERPRISE.toLowerCase() ||
		path.startsWith(`${SCIM_ENTERPRISE.toLowerCase()}:`)
	) {
		return;
	}

	throw new ScimProblem(400, 'Unsupported patch path.', 'invalidPath');
}

export function patchScimProfile(
	body: Record<string, unknown>,
	id: string,
	current: ScimProfile,
): ScimProfile {
	if (
		!Array.isArray(body.Operations) ||
		body.Operations.length === 0 ||
		body.Operations.length > 100
	) {
		throw new ScimProblem(400, 'Supply between one and 100 patch operations.', 'invalidSyntax');
	}

	const profile: ScimProfile = { ...current, name: { ...current.name } };

	for (const input of body.Operations) {
		if (!object(input) || typeof input.op !== 'string') {
			throw new ScimProblem(400, 'Each patch operation requires an op.', 'invalidSyntax');
		}

		const op = input.op.toLowerCase();

		if (op !== 'add' && op !== 'replace' && op !== 'remove') {
			throw new ScimProblem(
				400,
				'Use the add, replace, or remove patch operation.',
				'invalidSyntax',
			);
		}

		if (input.path === undefined) {
			if (op === 'remove' || !object(input.value)) {
				throw new ScimProblem(400, 'Supply a path or a profile object.', 'invalidPath');
			}

			for (const [path, value] of Object.entries(input.value)) {
				applyPatchPath(profile, id, path, value, op);
			}
		} else {
			applyPatchPath(profile, id, text(input.path, 'Patch path', 512), input.value, op);
		}
	}

	return profile;
}

export function scimTag(representation: object): string {
	return `"${createHash('sha256').update(JSON.stringify(representation)).digest('base64url')}"`;
}

export function scimTagMatches(header: string | null, tag: string): boolean {
	return (
		header?.split(',').some((value) => {
			const offered = value.trim().replace(/^W\//u, '');

			return offered === '*' || offered === tag;
		}) ?? false
	);
}

export function scimFilter(value: string | null) {
	if (!value?.trim()) {
		return null;
	}

	const match = /^\s*(userName|emails\.value|externalId|id)\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/iu.exec(
		value,
	);

	try {
		if (match?.[1] && match[2]) {
			const search: unknown = JSON.parse(match[2]);

			return { attribute: match[1].toLowerCase(), value: text(search, 'Filter value') };
		}
	} catch {
		// Use one SCIM filter error for both syntax and invalid values.
	}
	throw new ScimProblem(
		400,
		'Use eq with a string for userName, emails.value, externalId, or id.',
		'invalidFilter',
	);
}

export function scimPage(url: URL) {
	function read(key: string, fallback: number): number {
		const value = url.searchParams.get(key);

		if (value === null) {
			return fallback;
		}

		if (!/^[+-]?\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) {
			return invalidValue('startIndex and count must be integers.');
		}

		return Number(value);
	}

	return {
		startIndex: Math.max(read('startIndex', 1), 1),
		count: Math.min(Math.max(read('count', SCIM_LIMIT), 0), SCIM_LIMIT),
	};
}
