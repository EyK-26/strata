/**
 * Every text of the framework that a visitor can read is in the catalogue. The sources are read
 * for texts that look like one; each is in the catalogue or on the English list below.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { parseForESLint } from 'eslint-parser-oxc';

import { PersistenceError, type PersistenceErrorCode } from '#core/database/errors';
import { mapDatabaseHttpError } from '#core/http/databaseError';
import { FRAMEWORK_TEXTS } from '#core/language/catalogue';

const ROOT = join(import.meta.dir, '../..');

const CATALOGUE = 'src/core/language/catalogue.ts';

/**
 * What developers and operators work with. A sentence there is theirs, but the message of an
 * HTTP error or refusal is read in any folder.
 */
const DEVELOPER_SOURCES = [
	'src/bootstrap/application/',
	'src/bootstrap/testing/',
	'src/bootstrap/react/build.ts',
	'src/core/cache/',
	'src/core/database/',
	'src/core/events/',
	'src/core/lifecycle/',
	'src/core/logging/',
	'src/core/openapi/',
	'src/core/queue/',
	'src/core/scheduler/',
];

/**
 * Files only a program or a developer reads: their texts are not asked for, though a catalogue
 * text used there still counts as used.
 */
const PROGRAM_SOURCES = new Set([
	'src/bootstrap/accountCommands.ts',
	'src/bootstrap/auth/accountApiRoutes.ts',
	'src/bootstrap/auth/accountCreation.ts',
	'src/bootstrap/auth/accountSchema.ts',
	'src/bootstrap/auth/authSelection.ts',
	'src/bootstrap/auth/scim.ts',
	'src/bootstrap/auth/scimProtocol.ts',
	'src/bootstrap/discovery.ts',
	'src/bootstrap/health.ts',
	'src/bootstrap/integrations/billingService.ts',
	'src/bootstrap/integrations/webhookRoutes.ts',
	'src/bootstrap/migrationCommands.ts',
	'src/bootstrap/redisServerVersion.ts',
	'src/bootstrap/routeContract.ts',
	'src/bootstrap/router/define.ts',
	'src/bootstrap/secretsGuard.ts',
	'src/bootstrap/webhooks.ts',
	'src/core/auth/policy.ts',
	'src/core/auth/scimAuthMiddleware.ts',
	'src/core/http/developmentError.ts',
	'src/core/http/scimThrottleMiddleware.ts',
	'src/core/security/safeUrl.ts',
	'src/core/security/stripeWebhook.ts',
	'src/core/security/webhookSignature.ts',
	'src/core/workspace/postgresAppRole.ts',
	'src/core/workspace/publicWorkspaceHost.ts',
]);

/** Errors and refusals whose message is answered to the client. */
const ANSWERED =
	/^new \w*(HttpError|RequestError|NotFoundError|ConflictError|EntityError|ValidationError|ForbiddenError|UnauthorizedError|CredentialsError|TooLargeError|FailedError|ServerError|UnavailableError|RequiredError)$|(refusalResponse|edgeErrorResponse|tooManyRequestsResponse|htmlErrorResponse)$/;

/** Errors and log calls a developer reads. */
const FOR_DEVELOPERS =
	/^new (TypeError|Error|RangeError|SyntaxError|AggregateError|DOMException|IdentityProviderError)$|^bootRefusal$|^assert|console\.|\b(logger|log)\??\.|\.(warn|error|info|debug)$/;

const SENTENCE = /^[A-Z":{][^\n]* [^\n]*[.?!…]$/;

/** Properties whose value is shown as it is, a sentence or not. */
const SHOWN_PROPERTIES = new Set(['title', 'subject', 'label']);

/** A text with `{}` where it takes a value, so that a template and a catalogue text compare. */
function shape(text: string): string {
	return text.replace(/:[a-z]+/g, '{}');
}

const catalogued = new Set(FRAMEWORK_TEXTS.map(shape));

interface Place {
	/** The nearest call or `new` around the text, in the same function. */
	readonly call: string;
	readonly property: string;
}

interface Scan {
	/** Every string of the source, as written and as a shape. */
	readonly strings: Set<string>;
	/** Texts a visitor may read that the catalogue lacks. */
	readonly unlisted: string[];
}

function isNode(value: unknown): value is object {
	return (
		typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string'
	);
}

function source(code: string, node: unknown): string {
	const range: unknown = isNode(node) ? Reflect.get(node, 'range') : undefined;

	return Array.isArray(range) ? code.slice(Number(range[0]), Number(range[1])) : '';
}

/** The string a node writes, with `{}` for each value of a template. */
function written(node: object): string | undefined {
	const type: unknown = Reflect.get(node, 'type');

	if (type === 'Literal') {
		const value: unknown = Reflect.get(node, 'value');

		return typeof value === 'string' ? value : undefined;
	}

	if (type !== 'TemplateLiteral') {
		return undefined;
	}

	const quasis: unknown = Reflect.get(node, 'quasis');

	return Array.isArray(quasis)
		? quasis.map((quasi) => String(Reflect.get(Reflect.get(quasi, 'value'), 'cooked'))).join('{}')
		: undefined;
}

function placeOf(code: string, node: object, outer: Place): Place {
	const type = String(Reflect.get(node, 'type'));

	if (type === 'NewExpression') {
		return { ...outer, call: `new ${source(code, Reflect.get(node, 'callee'))}` };
	}

	if (type === 'CallExpression') {
		return { ...outer, call: source(code, Reflect.get(node, 'callee')).replace(/\s+/g, '') };
	}

	if (type === 'Property') {
		return { ...outer, property: source(code, Reflect.get(node, 'key')) };
	}

	// What a function inside a call says is not the call's argument.
	return type.includes('Function') ? { ...outer, call: '' } : outer;
}

function isVisitorText(text: string, place: Place, path: string): boolean {
	if (ANSWERED.test(place.call) && /^[A-Z":{]/.test(text) && text.includes(' ')) {
		return true;
	}

	if (FOR_DEVELOPERS.test(place.call) || DEVELOPER_SOURCES.some((part) => path.startsWith(part))) {
		return false;
	}

	return SENTENCE.test(text) || (SHOWN_PROPERTIES.has(place.property) && /^[A-Z]/.test(text));
}

function scan(path: string, code: string, into: Scan = { strings: new Set(), unlisted: [] }): Scan {
	const { ast } = parseForESLint(code, { filePath: path, range: true });

	function visit(node: object, outer: Place): void {
		const place = placeOf(code, node, outer);

		const text = written(node);

		if (text !== undefined) {
			into.strings.add(text).add(shape(text));

			if (
				!PROGRAM_SOURCES.has(path) &&
				!catalogued.has(shape(text)) &&
				isVisitorText(text, place, path)
			) {
				into.unlisted.push(text);
			}
		}

		for (const [key, value] of Object.entries(node)) {
			if (key !== 'parent') {
				for (const child of Array.isArray(value) ? value : [value]) {
					if (isNode(child)) {
						visit(child, place);
					}
				}
			}
		}
	}

	visit(ast, { call: '', property: '' });

	return into;
}

async function scanSources(): Promise<Scan> {
	const found: Scan = { strings: new Set(), unlisted: [] };

	for (const path of new Bun.Glob('src/**/*.{ts,tsx}').scanSync({ cwd: ROOT })) {
		if (path !== CATALOGUE) {
			scan(path, await Bun.file(join(ROOT, path)).text(), found);
		}
	}

	return found;
}

/**
 * Texts that stay English, under the reason nobody but a developer or a program reads them. Files
 * that hold only such texts are in PROGRAM_SOURCES instead.
 */
const ENGLISH_ON_PURPOSE: readonly string[] = [
	// Refusals of tokens and API clients.
	'The token expiry exceeds the application limit.',
	'Expected an array of up to 64 token abilities.',
	'Expected a named token ability.',
	'Expected a positive whole number of days for token expiry.',
	'Requested token abilities are unavailable.',
	'This API token does not give access to this workspace. Create one while signed in to this workspace, with the abilities it needs.',
	'Verified workspace is unavailable.',
	'This route does not accept API tokens.',
	'Credential admission refused.',
	'Password confirmation requires an Authorization credential.',
	'Password confirmation requires a browser session.',
	// Malformed multipart and JSON bodies.
	'Multipart header exceeds its limit.',
	'Truncated multipart request.',
	'Invalid multipart opening boundary.',
	'Too many multipart fields.',
	'Invalid multipart headers.',
	'Invalid multipart header.',
	'Duplicate multipart header.',
	'Encoded multipart parts are unsupported.',
	'Expected a form-data disposition.',
	'Invalid multipart disposition parameters.',
	'Duplicate multipart disposition parameter.',
	'Multipart field name is required.',
	'Truncated multipart body.',
	'Unexpected data after multipart closing boundary.',
	'Content-Type must identify a JSON body.',
	'Content-Type must identify a JSON body. To read a form, extend WebFormRequest.',
	'Request body must be valid JSON.',
	// `If-Match` and `ETag` refusals, and a route declared without its parameter.
	'If-Match header is required.',
	'Resource ETag does not match If-Match.',
	'Resource ETag matches If-None-Match.',
	// Workspace headers and their configuration.
	'Invalid x-workspace-id header. Expected a positive integer workspace ID.',
	'Workspace header does not match the selected workspace.',
	'Public workspace host resolver is required.',
	'Default workspace is unavailable. Run bun strata migrate locally or bun strata migrate --test for the test database.',
	// Stripe webhooks: the client is a program.
	'Invalid Stripe JSON.',
	'Invalid Stripe event.',
	'Invalid Stripe subscription.',
	'STRIPE_WEBHOOK_SECRET is not set.',
	'Stripe customer is not linked.',
	'No price in billing.plans among {}: the subscription gives plan "free".',
	// OpenAPI descriptions.
	'The browser must retain the state cookie issued when sign-in started.',
	'Retain the state cookie issued when sign-in started.',
	'Retain the state cookie issued when sign-in started. The provider sends code on success and error on failure.',
	'Use a password with at least {} Unicode code points, at most {} UTF-8 bytes, and at least one non-whitespace character.',
	'The application origin.',
	'Mutations require a password, or a fresh confirmation for a passwordless session.',
	'Mutations require the current password.',
	'Omit the WebAuthn assertion to request authentication options.',
	// Start, configuration and health: an operator or developer reads it.
	'Cannot listen on {}:{}: {}. Stop what uses the port, or set PORT.',
	// Names and causes that are logged or matched, and never answered as they are.
	'Authentication account not found.',
	'OIDC',
	'OAuth',
];

const ADD_IT =
	'Add each of these to src/core/language/catalogue.ts, or to ENGLISH_ON_PURPOSE in this file under the reason nobody but a developer reads it.';

const found = await scanSources();

describe('the catalogue of the framework', () => {
	test('holds every text of the sources that a visitor can read', () => {
		const english = new Set(ENGLISH_ON_PURPOSE);

		expect(
			found.unlisted.filter((text) => !english.has(text)),
			ADD_IT,
		).toEqual([]);
	});

	test('holds no text the sources no longer use', () => {
		expect(FRAMEWORK_TEXTS.filter((text) => !found.strings.has(shape(text)))).toEqual([]);
	});

	test('the English list names each text once and only texts that still occur', () => {
		const unlisted = new Set(found.unlisted);

		expect(ENGLISH_ON_PURPOSE.filter((text) => !unlisted.has(text))).toEqual([]);
		expect(ENGLISH_ON_PURPOSE.length).toBe(new Set(ENGLISH_ON_PURPOSE).size);
	});
});

test('every message a failed database operation answers with is in the catalogue', () => {
	const codes: Record<PersistenceErrorCode, true> = {
		DATABASE_CONFIG_INVALID: true,
		DATABASE_TRANSACTION_SCOPE: true,
		DATABASE_TRANSACTION_FINISHED: true,
		DATABASE_TRANSACTION_ROLLBACK_ONLY: true,
		DATABASE_TRANSACTION_FAILED: true,
		DATABASE_TRANSACTION_UNKNOWN: true,
		DATABASE_POST_COMMIT_FAILED: true,
		DATABASE_UNIQUE_CONSTRAINT: true,
		DATABASE_RELATED_RECORD_CONSTRAINT: true,
		DATABASE_NOT_NULL_CONSTRAINT: true,
		DATABASE_CHECK_CONSTRAINT: true,
		DATABASE_INVALID_DATA: true,
		DATABASE_INVALID_CHARACTER: true,
		DATABASE_UNAVAILABLE: true,
		DATABASE_OPERATION_FAILED: true,
	};

	const answered = Object.keys(codes).map(
		(code) => mapDatabaseHttpError(new PersistenceError(code as PersistenceErrorCode)).message,
	);

	expect(answered.filter((message) => !catalogued.has(shape(message)))).toEqual([]);
});

test('every source that is left out exists', () => {
	expect(
		[...DEVELOPER_SOURCES, ...PROGRAM_SOURCES].filter((path) => !existsSync(join(ROOT, path))),
	).toEqual([]);
});

describe('the scan', () => {
	const read = (code: string, path = 'src/bootstrap/example.ts') => scan(path, code).unlisted;

	test.each([
		["throw new ForbiddenError('No entry here');", 'No entry here'],
		["refusalResponse(400, 'Nothing to see');", 'Nothing to see'],
		["const failed = { name: ['That name is taken.'] };", 'That name is taken.'],
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the source the scan reads
		['fail(`Only ${count} seats are left.`);', 'Only {} seats are left.'],
		["const page = { title: 'Orders' };", 'Orders'],
		["send({ subject: 'Welcome' });", 'Welcome'],
		["const field = { label: 'Quantity' };", 'Quantity'],
	])('finds %s', (code, text) => {
		expect(read(code)).toEqual([text]);
	});

	test.each([
		"logger.error('The thing failed.');",
		"throw new Error('This cannot happen here.');",
		"bootRefusal('The setting is wrong.');",
		"const column = 'created_at';",
		"refuse('Forbidden');",
		"throw new ForbiddenError(':model :id not found.');",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the source the scan reads
		'throw new NotFoundError(`${model} ${id} not found.`);',
	])('passes over %s', (code) => {
		expect(read(code)).toEqual([]);
	});

	test('reads an answered error in any folder, and other sentences only where visitors read', () => {
		const code = "note('Run the command again.'); throw new BadRequestError('Broken input here');";

		expect(read(code, 'src/core/database/example.ts')).toEqual(['Broken input here']);
		expect(read(code)).toEqual(['Run the command again.', 'Broken input here']);
	});
});
