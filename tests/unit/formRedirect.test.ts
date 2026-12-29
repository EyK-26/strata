import { describe, expect, spyOn, test } from 'bun:test';
import { createDecipheriv } from 'node:crypto';

import { CORE_ABILITY_CHECKER_TOKEN, CORE_POLICY_GATE_TOKEN } from '#bootstrap/config';
import {
	type Context,
	defineRoutes,
	get,
	post,
	put,
	redirect,
	resource,
	view,
} from '#bootstrap/routes';
import { runWithAuthContext } from '#core/auth/authContext';
import { absentAuth, authenticatedAuth } from '#core/auth/authOutcome';
import { Policy, PolicyGate } from '#core/auth/policy';
import { defineModel, field } from '#core/database/modelAuthoring';
import { ValidationError } from '#core/errors/http';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { flashSessionOptionsFromEnvironment } from '#core/http/flashSession';
import {
	formFailureResponse,
	type FormRequestOptions,
	readFormState,
	recordFormFailure,
	recordSubmittedForm,
	refusedFormErrors,
} from '#core/http/formState';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { WebFormRequest } from '#core/http/webFormRequest';
import { appLogger } from '#core/logging/logger';
import { purposeKey } from '#core/security/purposeKey';
import { rule } from '#core/validation/rules';
import { CORE_VIEW_RENDERER_TOKEN } from '#core/view/tokens';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

import { createClient } from '../../src/bootstrap/testing/client';
import { pageResponses } from '../../src/bootstrap/viewProvider';
import { ServiceContainer } from '../../src/core/contracts/container';
import { moduleRoutes } from '../helpers/compileRoutes';
import { useMarkedLanguage } from '../helpers/markedLanguage';
import { inProcess } from '../helpers/openServer';

import { createMockDependencies, defaultTestWorkspace } from './testHelpers';

const flash = flashSessionOptionsFromEnvironment(process.env);

const text = [rule.required(), rule.string()] as const;

class Profile extends WebFormRequest.rules({
	name: text,
	bio: [rule.string(), rule.maxLength(4500)],
	Password: [rule.string()],
	api_token: [rule.string()],
	client_secret: [rule.string()],
	OTP: [rule.string()],
	pin: [rule.string()],
	cvc: [rule.string()],
	cvv: [rule.string()],
	card: [rule.string()],
	code: [rule.string()],
	photo: [],
}) {
	static sensitive = ['Card'];
}

const SECRET_NAMES = [
	'mfa_code',
	'mfaCode',
	'otp_code',
	'totp',
	'one_time_code',
	'two_factor_code',
	'recovery_code',
	'backupCode',
	'passcode',
	'passphrase',
	'api_key',
	'apiKey',
	'access_key',
	'private-key',
	'card_number',
	'cardNumber',
	'card_cvc',
	'cvc2',
	'security_code',
	'webhook_secret',
	'refresh_token',
	'accessToken',
	'pin_code',
	'current_pin',
	'passwd',
	'pwd',
	'cc_number',
	'card_no',
	'encryption_key',
	'signing_key',
	'recovery_codes',
	'backup_codes',
	'backupCodes',
	'pass_phrase',
	'pass_code',
	'pass_word',
	'api_keys',
	'token_value',
	'access_token_value',
	'secretkey',
	'card_pin',
	'userPin',
	'pin',
	'pin_number',
	'tokens',
	'api_tokens',
	'accessTokens',
	'credit_card',
	'creditCardNumber',
	'card_cvc',
	'cardCvv',
	'sms_code',
	'verification_code',
	'auth_code',
	'ssn',
	'user_ssn',
	'cardno_again',
	'ccnumber_confirmation',
];

const ORDINARY_NAMES = [
	'code',
	'discount_code',
	'zip_code',
	'pinned',
	'keyboard',
	'card_holder',
	'secretary',
	'tokens_used',
	'max_tokens',
	'tot_price',
	'tot_paid',
	'discard_number',
	'scorecard_number',
	'access_keywords',
	'private_keynote',
	'tokenizer',
	'map_pin',
];

class Secrets extends WebFormRequest.rules({
	name: text,
	...Object.fromEntries(
		[...SECRET_NAMES, ...ORDINARY_NAMES].map((field) => [field, [rule.string()]]),
	),
}) {}

class Shared extends WebFormRequest.rules({ bio: text }) {}

/** One refusal object for every request, as a module-level constant is. */
const refusedForAll = new ValidationError('Closed for today.');

const waiting: (() => void)[] = [];

/** Resolves for two requests at once, so that their refusals overlap. */
const met = () =>
	new Promise<void>((resolve) => {
		waiting.push(resolve);

		if (waiting.length === 2) {
			for (const release of waiting.splice(0)) {
				release();
			}
		}
	});

const posted = {
	bio: 'kept',
	Password: 'hunter2',
	api_token: 't0ken',
	client_secret: 's3cret',
	OTP: '123456',
	pin: '9999',
	cvc: '111',
	cvv: '222',
	card: '4242',
	code: 'SW1A',
	undeclared: 'smuggled',
};

/** Stands in for a page file: the engine here only reports what it was given. */
function ProfilePage(_props: { title?: string }) {
	return null;
}

class Account extends defineModel({ table: 'profiles', fields: { id: field.number() } }) {}

/** What the driver throws when a write meets a unique index no rule checked. */
const duplicate = (table: string) => () => {
	throw Object.assign(new Error('duplicate key value violates unique constraint'), {
		code: 'ERR_POSTGRES_SERVER_ERROR',
		errno: '23505',
		table,
		constraint: `${table}_workspace_id_name_key`,
		detail: 'Key (workspace_id, name)=(1, Ada) already exists.',
	});
};

/** Writes the resource's own table. */
class Clashes {
	store() {
		return duplicate('profiles')();
	}
}

/** Fails in a table written beside the resource's, as an audit row is. */
class Elsewhere {
	store() {
		return duplicate('audit_log')();
	}
}

const clashing = (controller: typeof Clashes | typeof Elsewhere, path: string) =>
	resource(path, controller, { model: Account, only: ['store'], input: { store: Profile } });

class ClashPolicy extends Policy {
	override create() {
		return true;
	}
}

const web = defineRoutes({
	clash: clashing(Clashes, '/clash'),
	elsewhere: clashing(Elsewhere, '/elsewhere'),
	signup: post('/signup', duplicate('accounts'), { input: Profile }),
	form: get('/profile', () => view(ProfilePage, { title: 'Profile' })),
	save: post('/profile', ({ input }: Context<{ input: typeof Profile }>) => redirect(input.name), {
		input: Profile,
	}),
	replace: put(
		'/profile',
		({ input }: Context<{ input: typeof Profile }>) => redirect(input.name),
		{
			input: Profile,
		},
	),
	secrets: post('/secrets', () => redirect('/'), { input: Secrets }),
	danger: post('/danger', () => redirect('/'), { auth: 'required', passwordConfirm: true }),
	// Says it may be stored; a page showing a refused post may not.
	stored: get('/stored', () =>
		view(ProfilePage, {}, { headers: { 'cache-control': 'public, max-age=60' } }),
	),
	shown: post('/shown', () => view(ProfilePage, {})),
	taken: post('/taken', () => {
		throw new ValidationError('The name is taken.');
	}),
	invalid: post('/invalid', () => {
		throw new ValidationError();
	}),
	shared: post(
		'/shared',
		async (_context: Context<{ input: typeof Shared }>) => {
			await met();
			throw refusedForAll;
		},
		{ input: Shared },
	),
});

const api = defineRoutes({
	clash: clashing(Clashes, '/clash'),
	elsewhere: clashing(Elsewhere, '/elsewhere'),
	signup: post('/signup', duplicate('accounts'), { input: Profile }),
	move: post('/move', () => redirect('/elsewhere')),
	save: post('/profile', () => ({}), { input: Profile }),
});

function application(signedIn = false) {
	const container = new ServiceContainer();

	container.set(
		CORE_POLICY_GATE_TOKEN,
		new PolicyGate({ clash: new ClashPolicy(), elsewhere: new ClashPolicy() }),
	);
	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		requireAbility: () => undefined,
		tokenCan: () => true,
	});

	const dependencies = createMockDependencies(container, undefined, undefined, undefined, {
		features: {
			emailVerificationRequired: false,
			viewsEnabled: true,
			etagEnabled: true,
		},
		flash,
		metadata: () => ({
			authenticate: async (request) => {
				const id = Number(request.headers.get('x-test-user'));

				return signedIn && id
					? authenticatedAuth(
							{ id, role: 'member', authVersion: 0, isActive: true, abilities: [] },
							'session',
						)
					: absentAuth;
			},
			memberships: async () => [],
			workspaceAbilities: () => [],
			workspace: async () => defaultTestWorkspace,
		}),
	});

	container.set(
		CORE_VIEW_RENDERER_TOKEN,
		pageResponses(async (_name, data, options) => JSON.stringify({ ...data, ...options.form })),
	);

	const handle = inProcess({
		routes: moduleRoutes(dependencies, {
			surfaces: ['api', 'web'],
			modules: [{ name: 'application', routes: api, webRoutes: web }],
		}),
		env: { FRONTEND_MODE: 'react' },
	});

	const { token, cookie } = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

	const csrf = cookie.split(';')[0] as string;

	const submit = (
		fields: Record<string, string> | FormData,
		headers: Record<string, string> = {},
		path = '/profile',
	) => {
		const body = fields instanceof FormData ? fields : new URLSearchParams(fields);

		body.set('_token', token);

		return handle(
			new Request(`https://example.test${path}`, {
				method: 'POST',
				headers: {
					cookie: csrf,
					origin: 'https://example.test',
					referer: 'https://example.test/profile',
					accept: 'text/html,application/xhtml+xml',
					...headers,
				},
				body,
			}),
		);
	};

	const read = (path: string, setCookie: string, headers: Record<string, string> = {}) =>
		handle(
			new Request(`https://example.test${path}`, {
				headers: { cookie: setCookie.split(';')[0] as string, accept: 'text/html', ...headers },
			}),
		);

	return { handle, submit, read, csrf, token };
}

/** The JSON the stub renderer and the error responses send. */
const parsed = async (response: Response) => JSON.parse(await response.text());

const formCookieOf = (response: Response) =>
	response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${flash.cookieName}_form=`));

test('a unique violation is a refusal of the field, for a form and for JSON', async () => {
	const { handle, submit, read, csrf, token } = application(true);

	const signedIn = { 'x-test-user': '1' };

	const post = (path: string) =>
		handle(
			new Request(`https://example.test/api/v1${path}`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					accept: 'application/json',
					cookie: csrf,
					'x-csrf-token': token,
					origin: 'https://example.test',
					...signedIn,
				},
				body: JSON.stringify({ name: 'Ada' }),
			}),
		);

	const refused = await submit({ name: 'Ada' }, signedIn, '/clash');

	expect(refused.status).toBe(303);
	const page = await parsed(await read('/profile', formCookieOf(refused) as string, signedIn));

	expect(page.errors).toEqual({ name: ['The value is already in use.'] });

	const api = await post('/clash');

	expect(api.status).toBe(422);
	expect((await parsed(api)).details).toEqual({ name: ['The value is already in use.'] });

	// The same column of another table is not the field that was sent.
	expect((await post('/elsewhere')).status).toBe(409);

	// A route with no model has the table of the violation to go by.
	const unbound = await post('/signup');

	expect(unbound.status).toBe(422);
	expect((await parsed(unbound)).details).toEqual({ name: ['The value is already in use.'] });
});

test('the test client reads the errors of a form that was sent back', async () => {
	const { handle } = application();

	const client = createClient(
		() => ({
			origin: 'https://example.test',
			csrf: csrfTokenOptionsFromEnvironment(process.env),
			url: (name) => name,
			dispatch: handle,
			formErrors: (cookies) => refusedFormErrors(cookies, flash),
			mark: () => 0,
			errorsSince: async () => [],
		}),
		'guest',
		async () => undefined,
	);

	// No page was read: the form is sent back to the home page, as for a browser there.
	const refused = await client.calls.post('/profile', new URLSearchParams());

	refused.assertStatus(303).assertInvalid('name');
	expect(() => refused.assertInvalid('photo')).toThrow('an error for "photo"');
});

describe('a form that follows redirects itself', () => {
	test('is told where to go instead of being redirected', async () => {
		const { submit } = application();

		const enhanced = await submit({ name: '/done' }, { 'strata-form': '1' });

		expect(enhanced.status).toBe(204);
		expect(enhanced.headers.get('location')).toBeNull();
		expect(enhanced.headers.get('strata-location')).toBe('/done');

		expect((await submit({ name: '/done' })).status).toBe(303);
	});
});

test('a page as the answer to a form with JavaScript is refused, not shown as a failure', async () => {
	const { submit } = application();

	const logged = spyOn(appLogger, 'error').mockImplementation(() => {});

	try {
		expect((await submit({}, { 'strata-form': '1' }, '/shown')).status).toBe(500);
		expect(String(logged.mock.calls[0]?.[1]?.error)).toContain(
			'returned a page to a form with JavaScript: redirect(), or post from a page without hydrate.',
		);
		expect((await submit({}, {}, '/shown')).status).toBe(200);
	} finally {
		logged.mockRestore();
	}
});

test('an API route keeps its redirect whatever a client claims to be', async () => {
	const { submit } = application();

	const response = await submit({}, { 'strata-form': '1' }, '/api/v1/move');

	expect(response.headers.get('location')).toBe('/elsewhere');
});

describe('a refused form post', () => {
	test('returns to the page it came from with errors and old input, once', async () => {
		const { submit, read } = application();

		const refused = await submit(posted);

		expect(refused.status).toBe(303);
		expect(refused.headers.get('location')).toBe('/profile');

		const cookie = formCookieOf(refused) as string;

		expect(cookie).toContain('; Path=/; HttpOnly; SameSite=Lax; Max-Age=60');
		expect(cookie).not.toContain('kept');

		const page = await read('/profile', cookie);

		expect(page.headers.get('cache-control')).toBe('private, no-store');
		expect(formCookieOf(page)).toContain('Max-Age=0');
		expect(await parsed(page)).toEqual({
			title: 'Profile',
			posted: { verb: 'POST', action: '/profile' },
			errors: { name: ['"name" is required.'] },
			old: { name: [], bio: 'kept', code: 'SW1A', photo: [] },
		});
	});

	test('is shown by a response nothing may store, whatever the page says', async () => {
		const { submit, read } = application();

		const referer = { referer: 'https://example.test/stored' };

		const cookie = formCookieOf(await submit(posted, referer)) as string;

		expect((await read('/stored', cookie)).headers.get('cache-control')).toBe('private, no-store');
	});

	test('records the verb the form declared and the path it posted to', async () => {
		const { submit, read } = application();

		const refused = await submit(posted, {}, '/profile?_method=PUT');

		const page = await read('/profile', formCookieOf(refused) as string);

		expect((await parsed(page)).posted).toEqual({ verb: 'PUT', action: '/profile' });
	});

	test('sends a password confirmation back to the page of the form', async () => {
		const { submit } = application(true);

		const response = await submit({}, { 'x-test-user': '1' }, '/danger');

		expect(response.headers.get('location')).toBe('/confirm-password?redirect=%2Fprofile');
	});

	test('keeps a list field as a list and never a file', async () => {
		const { submit, read } = application();

		const body = new FormData();

		body.append('bio[]', 'a');
		body.append('photo', new File(['x'], 'x.txt'));

		const page = await read('/profile', formCookieOf(await submit(body)) as string);

		// A file is never kept, and an empty list stands for a field that posted nothing.
		expect((await parsed(page)).old).toEqual({ name: [], bio: ['a'], code: [] });
	});

	test('carries a refusal the handler throws, under "form"', async () => {
		const { submit, read } = application();

		const refused = await submit({}, {}, '/taken');

		const page = await read('/profile', formCookieOf(refused) as string);

		expect(await parsed(page)).toMatchObject({
			posted: { verb: 'POST', action: '/taken' },
			errors: { form: ['The name is taken.'] },
			old: {},
		});
	});

	test('keeps each visitor\u2019s input apart when two requests throw the same object', async () => {
		const { submit, read } = application();

		const answers = await Promise.all(
			['alice', 'bob'].map((bio) => submit({ bio }, {}, '/shared')),
		);

		const kept = await Promise.all(
			answers.map(async (answer) => parsed(await read('/profile', formCookieOf(answer) as string))),
		);

		expect(kept.map((state) => state.old.bio)).toEqual(['alice', 'bob']);
	});

	test('leaves the cookie for its page: another page, a JSON read and an altered cookie see nothing', async () => {
		const { submit, read } = application();

		const cookie = formCookieOf(await submit(posted)) as string;

		for (const response of [
			await read('/profile?tab=2', cookie),
			await read('/profile', cookie, { accept: 'application/json' }),
			await read(
				'/profile',
				cookie.replace(/=(.)/, (_, first) => `=${first === 'A' ? 'B' : 'A'}`),
			),
			await read('/profile', `${flash.cookieName}_form=short`),
		]) {
			expect(await response.text()).not.toContain('kept');
			expect(formCookieOf(response)).toBeUndefined();
		}
	});

	test('is shown only to the visitor who posted it', async () => {
		const { submit, read } = application(true);

		const cookie = formCookieOf(await submit(posted, { 'x-test-user': '1' })) as string;

		const others: Record<string, string>[] = [{ 'x-test-user': '2' }, {}];

		for (const headers of others) {
			expect(await (await read('/profile', cookie, headers)).text()).not.toContain('kept');
		}

		expect(await (await read('/profile', cookie, { 'x-test-user': '1' })).text()).toContain('kept');
	});

	test.each<[string, Record<string, string>]>([
		['no Referer', { referer: '' }],
		['a Referer of another origin', { referer: 'https://evil.test/profile' }],
		['a Referer of another scheme', { referer: 'http://example.test/profile' }],
		[
			'a Referer the browser would read as another host',
			{ referer: 'https://example.test//evil.test' },
		],
		['a Referer that is not a URL', { referer: 'profile' }],
	])('with %s is answered by the 422 page, never a redirect', async (_case, headers) => {
		const { submit } = application();

		const response = await submit(posted, headers);

		expect(response.status).toBe(422);
		expect(response.headers.get('location')).toBeNull();
		expect(formCookieOf(response)).toBeUndefined();
	});

	test('returns to a page whose query holds a URL', async () => {
		const { submit } = application();

		const response = await submit(posted, {
			referer: 'https://example.test/profile?from=https://other.test/a#top',
		});

		expect(response.headers.get('location')).toBe('/profile?from=https://other.test/a');
	});

	test('never sends an obviously secret field back, and keeps an ordinary code', async () => {
		const { submit, read } = application();

		const typed = Object.fromEntries(
			[...SECRET_NAMES, ...ORDINARY_NAMES].map((name) => [name, `typed ${name}`]),
		);

		const refused = await submit(typed, {}, '/secrets');

		const state = await parsed(await read('/profile', formCookieOf(refused) as string));

		expect(Object.keys(state.old).sort()).toEqual([...ORDINARY_NAMES, 'name'].sort());
	});

	test('keeps the whole Set-Cookie within 3000 bytes, dropping the longest values first', async () => {
		const { submit, read } = application();

		const noise = (length: number) =>
			Buffer.from(crypto.getRandomValues(new Uint8Array(length))).toString('base64');

		const refused = await submit({ bio: noise(2400), code: noise(30) });

		const cookie = formCookieOf(refused) as string;

		expect(Buffer.byteLength(cookie)).toBeLessThanOrEqual(3000);

		const state = await parsed(await read('/profile', cookie));

		expect(state.old.bio).toBeUndefined();
		expect(state.old.code).toBeString();
		expect(state.errors.bio).toEqual(['This was too long to keep. Please enter it again.']);
		expect(state.errors.name).toBeDefined();
	});

	test('never seals a value too long to fit, however well it compresses', async () => {
		const { submit, read } = application();

		const refused = await submit({ bio: 'a'.repeat(5000), code: 'b'.repeat(4000) });

		const state = await parsed(await read('/profile', formCookieOf(refused) as string));

		expect(state.old.bio).toBeUndefined();
		expect(state.old.code).toHaveLength(4000);
		// What the rules said stays first: a page that shows one message shows that one.
		expect(state.errors.bio).toEqual([
			expect.stringContaining('4500'),
			'This was too long to keep. Please enter it again.',
		]);
	});

	test('answers JSON and API requests with the errors', async () => {
		const { submit, handle } = application();

		const json = await submit(posted, { accept: 'application/json' });

		expect(json.status).toBe(422);
		expect((await parsed(json)).details.name).toBeDefined();

		const response = await handle(
			new Request('https://example.test/api/v1/profile', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					referer: 'https://example.test/profile',
					origin: 'https://example.test',
				},
				body: '{}',
			}),
		);

		expect(response.status).not.toBe(303);
	});
});

describe('the form cookie', () => {
	const options: FormRequestOptions = { flash, acceptsOrigin: () => true };

	const inContext = <T extends object | string | null | undefined>(
		workspace: number,
		user: number,
		work: () => T,
	) =>
		runWithWorkspace({ id: workspace, slug: 'w' }, () =>
			runWithAuthContext(
				{ id: user, role: 'member', authVersion: 0, isActive: true, abilities: [] },
				null,
				() =>
					runWithRequestMeta(
						{ ipAddress: null, userAgent: null, forms: options, transport: {} },
						work,
					),
			),
		);

	function sealed(errors: Record<string, string[]> = { name: ['taken'] }) {
		const request = new Request('https://a.test/x', {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				referer: 'https://a.test/x',
			},
		});

		const error = new ValidationError('no', errors);

		recordSubmittedForm(request, []);
		recordFormFailure(error, request);

		return formFailureResponse(error, request);
	}

	const stateFor = (cookie: string) =>
		readFormState(
			new Request('https://a.test/x', { headers: { cookie: cookie.split(';')[0] as string } }),
		);

	test('is sealed under a key of its own, in a redirect nothing may store', async () => {
		const response = await inContext(1, 1, () => sealed() as Response);

		const [, value = ''] = /=([^;]*)/.exec(response.headers.get('set-cookie') ?? '') ?? [];

		const bytes = Buffer.from(value, 'base64url');

		const decipher = createDecipheriv(
			'aes-256-gcm',
			purposeKey(flash.secret, 'form'),
			bytes.subarray(0, 12),
		);

		decipher.setAuthTag(bytes.subarray(-16));

		const body = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);

		expect(Buffer.from(Bun.inflateSync(body)).toString()).toContain('"page":"/x"');
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	test('notes nothing where no request has a receipt', () => {
		const request = new Request('https://a.test/x', {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				referer: 'https://a.test/x',
			},
		});

		const error = new ValidationError('no');

		const answered = runWithRequestMeta(
			{ ipAddress: null, userAgent: null, forms: options },
			() => {
				recordFormFailure(error, request);

				return formFailureResponse(error, request);
			},
		);

		expect(answered).toBeUndefined();
	});

	test('answers only the refusal it was noted for', () => {
		const request = new Request('https://a.test/x', {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				referer: 'https://a.test/x',
			},
		});

		const answered = inContext(1, 1, () => {
			recordFormFailure(new ValidationError('first'), request);

			return formFailureResponse(new ValidationError('second'), request);
		});

		expect(answered).toBeUndefined();
	});

	test('is read by the visit of its page and by nothing that posts to it', async () => {
		const cookie = (await inContext(1, 1, () => sealed()?.headers.get('set-cookie'))) as string;

		const post = new Request('https://a.test/x', {
			method: 'POST',
			headers: { cookie: cookie.split(';')[0] as string },
		});

		expect(inContext(1, 1, () => readFormState(post))).toBeUndefined();
	});

	test('is not read in another workspace or by another visitor', async () => {
		const cookie = (await inContext(1, 1, () => sealed()?.headers.get('set-cookie'))) as string;

		expect((await inContext(1, 1, () => stateFor(cookie)))?.state.errors).toEqual({
			name: ['taken'],
		});
		expect(inContext(2, 1, () => stateFor(cookie))).toBeUndefined();
		expect(inContext(1, 2, () => stateFor(cookie))).toBeUndefined();
	});

	test('expires, whatever the browser keeps', async () => {
		const cookie = (await inContext(1, 1, () => sealed()?.headers.get('set-cookie'))) as string;

		const now = Date.now;

		try {
			Date.now = () => now() + 61_000;
			expect(inContext(1, 1, () => stateFor(cookie))).toBeUndefined();
		} finally {
			Date.now = now;
		}
	});

	test('is not sent when the errors alone are too large', () => {
		const many = Object.fromEntries(
			Array.from({ length: 200 }, (_, index) => [`field${index}`, [crypto.randomUUID()]]),
		);

		expect(inContext(1, 1, () => sealed(many))).toBeUndefined();
	});
});

describe('a refused form post in another language', () => {
	useMarkedLanguage();

	test('brings translated errors back to the page, the form-wide one and a dropped value too', async () => {
		const { submit, read } = application();

		const shown = async (refused: Response) =>
			(await parsed(await read('/profile', formCookieOf(refused) as string))).errors;

		expect(await shown(await submit({ bio: 'x'.repeat(5000) }))).toEqual({
			name: ['[["<<name>>" is required.]]'],
			bio: [
				'[["bio" must be at most 4500 characters.]]',
				'[[This was too long to keep. Please enter it again.]]',
			],
		});
		expect(await shown(await submit({}, {}, '/invalid'))).toEqual({
			form: ['[[The given data was invalid.]]'],
		});
	});
});
