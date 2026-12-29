import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';

import type { Server } from 'bun';

import { CORE_POLICY_GATE_TOKEN } from '#bootstrap/config';
import { PolicyGate } from '#core/auth/policy';
import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
} from '#core/contracts/serviceTokens';
import { ForbiddenError } from '#core/errors/http';
import type { Middleware } from '#core/http/middleware';
import { parseFormBody } from '#core/http/parseFormBody';
import { parseJsonBody } from '#core/http/validation';
import { fileReader } from '#core/validation/uploads';

import { ServiceContainer } from '../../src/core/contracts/container';
import { serve } from '../helpers/openServer';
import { Note, useRlsRequestApplication } from '../helpers/rlsRequestApplication';

// How long a request keeps a database connection. The pool of this application holds one, so a
// request that has it leaves none for the next.

const fixture = useRlsRequestApplication();

const steps: string[] = [];

const logs: { message: string; context?: Record<string, unknown> }[] = [];

/** Settles when a request has passed the throttle, the last question asked before its work. */
let passed = Promise.withResolvers<void>();

let limited = false;

let release = Promise.withResolvers<void>();

let holding = Promise.withResolvers<void>();

let server: Server<unknown>;

const record: Middleware = async (_request, next) => {
	steps.push('middleware');

	return next();
};

async function store(title: string) {
	steps.push(`handler ${title}`);
	const note = await Note.create({ workspace_id: 1, title });

	return Response.json({ title: note.get('title') }, { status: 201 });
}

const title = (payload: unknown) => String(Reflect.get(Object(payload), 'title'));

const readFile = fileReader({ types: ['text/plain'], maxBytes: 3_000_000 });

beforeAll(() => {
	const container = new ServiceContainer();

	container.set(CORE_HTTP_THROTTLES_TOKEN, { notes: { maxAttempts: 5, decaySeconds: 60 } });
	container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, {
		closed: false,
		resolve: () => ({
			async attempt(_key, { scope }) {
				// The routes beside the one under test count against the API limit.
				if (scope !== 'route-throttle:notes') {
					return 'allowed' as const;
				}

				steps.push('throttle');
				passed.resolve();

				return limited ? ('limited' as const) : ('allowed' as const);
			},
			dispose() {},
		}),
		clear() {},
	});
	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		tokenCan: () => false,
		requireAbility: (_user, ability) => {
			throw new ForbiddenError(`Missing ability "${ability}".`);
		},
	});
	const policies = new PolicyGate();

	policies.register('note', {
		viewAny: () => true,
		view: () => true,
		// A policy may ask the database, in the workspace of the request.
		create: async () => {
			steps.push('policy');

			return (await Note.query().count()) > 0;
		},
		update: () => true,
		delete: () => true,
	});
	container.set(CORE_POLICY_GATE_TOKEN, policies);

	const kernel = fixture.kernel(container);

	const open = { auth: 'required', token: 'identity', throttle: 'notes' } as const;

	const raised = { request: { maxBodyBytes: 4_000_000 } };

	const json = async (request: Request) => store(await parseJsonBody(request, title));

	const refused = () => store('refused');

	const routes = {
		'/json': { POST: kernel.route(json, open) },
		'/checked': {
			POST: kernel.route(json, {
				...open,
				policy: { resource: 'note', action: 'create' },
				middleware: [record],
			}),
		},
		'/large': { POST: kernel.route(json, { ...open, ...raised }) },
		'/form': {
			POST: kernel.route(
				async (request: Request) => store(title(await parseFormBody(request))),
				open,
			),
		},
		'/file': {
			POST: kernel.route(
				async (request: Request) => {
					const { contents } = await readFile(request);

					return store(new TextDecoder().decode(contents.subarray(0, 9)).trim());
				},
				{ ...open, ...raised },
			),
		},
		'/text': { POST: kernel.route(async (request: Request) => store(await request.text()), open) },
		'/stream': {
			POST: kernel.route(
				async (request: Request) => {
					steps.push('handler started');
					passed.resolve();

					return store((await request.text()).slice(0, 9));
				},
				{ auth: 'required', token: 'identity', ...raised },
			),
		},
		'/late': {
			POST: kernel.route(json, { ...open, request: { deadlineMs: 1_500 } }),
		},
		'/hold': {
			GET: kernel.route(
				async () => {
					holding.resolve();
					await release.promise;

					return new Response('held');
				},
				{ auth: 'required', token: 'identity' },
			),
		},
		'/notes': {
			GET: kernel.route(async () => Response.json({ notes: await Note.query().count() }), {
				auth: 'required',
				token: 'identity',
			}),
		},
		'/refused/guest': { POST: kernel.route(refused, { ...open, csrf: 'exempt' }) },
		'/refused/ability': { POST: kernel.route(refused, { ability: 'note:write' }) },
		'/refused/token-ability': { POST: kernel.route(refused, { tokenAbility: 'note:write' }) },
		'/refused/admin': { POST: kernel.route(refused, { ...open, admin: true }) },
		'/refused/signature': { POST: kernel.route(refused, { signed: true }) },
		'/refused/password': { POST: kernel.route(refused, { ...open, passwordConfirm: true }) },
		'/refused/inner': {
			POST: kernel.route(refused, { ability: 'note:write', middleware: [record] }),
		},
		'/refused/page': {
			POST: kernel.route(refused, { surface: 'web', auth: 'required', csrf: 'exempt' }),
		},
	};

	server = serve({
		port: 0,
		hostname: '127.0.0.1',
		logger: {
			debug() {},
			info: (message, context) => void logs.push({ message, context }),
			warn: (message, context) => void logs.push({ message, context }),
			error: (message, context) => void logs.push({ message, context }),
		},
		routes,
	});
});

beforeEach(() => {
	steps.length = 0;
	logs.length = 0;
	limited = false;
	passed = Promise.withResolvers();
	holding = Promise.withResolvers();
	release = Promise.withResolvers();
});

afterAll(() => server?.stop(true));

const bearer = () => ({ Authorization: `Bearer ${fixture.token}` });

/** A POST whose body the test completes, or never does. */
async function post(path: string, headers: Record<string, string>, first: string) {
	const answered = Promise.withResolvers<string>();

	let received = '';

	const socket = await Bun.connect({
		hostname: '127.0.0.1',
		port: Number(server.port),
		socket: {
			data(_socket, chunk) {
				received += chunk.toString();

				if (received.includes('\r\n\r\n')) {
					answered.resolve(received);
				}
			},
			close: () => answered.resolve(received),
		},
	});

	const head = Object.entries({ Host: '127.0.0.1', ...headers }).map(
		([name, value]) => `${name}: ${value}\r\n`,
	);

	// One write can take less than a large body.
	const write = async (text: string) => {
		let bytes = Buffer.from(text);

		while (bytes.length) {
			bytes = bytes.subarray(socket.write(bytes));

			if (bytes.length) {
				await Bun.sleep(1);
			}
		}
	};

	await write(`POST ${path} HTTP/1.1\r\n${head.join('')}\r\n${first}`);

	return {
		write,
		close: () => socket.terminate(),
		status: () => answered.promise.then((text) => Number(text.split(' ', 2)[1])),
	};
}

const framed = (type: string | undefined, body: string) => ({
	headers: { ...(type ? { 'Content-Type': type } : {}), 'Content-Length': String(body.length) },
	body,
});

const chunk = (text: string) => `${text.length.toString(16)}\r\n${text}\r\n`;

const part = 'Content-Disposition: form-data; name="file"; filename="a.txt"';

const large = ' '.repeat(1_500_000);

const bodies = [
	['JSON', '/json', framed('application/json', '{"title":"received"}')],
	['JSON without a type', '/json', framed(undefined, '{"title":"received"}')],
	[
		'chunked JSON',
		'/json',
		{
			headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
			body: `${chunk('{"title":')}${chunk('"received"}')}0\r\n\r\n`,
		},
	],
	[
		'JSON above the default limit',
		'/large',
		framed('application/json', `{"title":"received"${large}}`),
	],
	[
		'chunked JSON above the default limit',
		'/large',
		{
			headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
			body: `${chunk('{"title":"received"')}${chunk(`${large}}`)}0\r\n\r\n`,
		},
	],
	['a form', '/form', framed('application/x-www-form-urlencoded', 'title=received&more=1')],
	[
		'an upload',
		'/file',
		framed(
			'multipart/form-data; boundary=x',
			`--x\r\n${part}\r\nContent-Type: text/plain\r\n\r\nreceived ${large}\r\n--x--\r\n`,
		),
	],
	['text', '/text', framed('text/plain', 'received')],
] as const;

test.each(bodies)(
	'%s that is still on its way holds no connection',
	async (_name, path, { headers, body }) => {
		const half = Math.floor(body.length / 2);

		const sender = await post(path, { ...bearer(), ...headers }, body.slice(0, half));

		await passed.promise;
		const other = await fetch(new URL('/notes', server.url), { headers: bearer() });

		expect(other.status).toBe(200);
		expect(steps).toEqual(['throttle']);
		await sender.write(body.slice(half));
		expect(await sender.status()).toBe(201);
		expect(steps).toEqual(['throttle', 'handler received']);
		sender.close();
	},
);

test('policies and middleware follow the body, inside the transaction', async () => {
	const { headers, body } = framed('application/json', '{"title":"received"}');

	const sender = await post('/checked', { ...bearer(), ...headers }, body.slice(0, 5));

	await passed.promise;
	expect((await fetch(new URL('/notes', server.url), { headers: bearer() })).status).toBe(200);
	expect(steps).toEqual(['throttle']);
	await sender.write(body.slice(5));
	expect(await sender.status()).toBe(201);
	expect(steps).toEqual(['throttle', 'policy', 'middleware', 'handler received']);
	sender.close();
});

type Refusal = readonly [
	name: string,
	status: number,
	path: string,
	headers?: () => Record<string, string>,
	length?: string,
];

const refusals: readonly Refusal[] = [
	['a declared length above the limit', 413, '/json', bearer, '9999999'],
	['a guest', 401, '/refused/guest', () => ({})],
	['a guest on a page', 302, '/refused/page', () => ({})],
	['a wrong CSRF token', 403, '/json', () => ({ Cookie: fixture.cookie, 'X-CSRF-Token': 'wrong' })],
	['a missing ability', 403, '/refused/ability'],
	['a missing token ability', 403, '/refused/token-ability'],
	['a missing ability of a wrapped route', 403, '/refused/inner'],
	['a visitor who is no administrator', 403, '/refused/admin'],
	['a missing signature', 403, '/refused/signature'],
	['a missing password confirmation', 423, '/refused/password'],
	['too many requests', 429, '/json'],
];

test.each(refusals)(
	'%s is refused with %i before the body arrives',
	async (name, status, path, headers = bearer, length = '20') => {
		limited = name === 'too many requests';

		const sender = await post(
			path,
			{ ...headers(), 'Content-Type': 'application/json', 'Content-Length': length },
			'{"title"',
		);

		expect(await sender.status()).toBe(status);
		expect(steps.filter((step) => step !== 'throttle')).toEqual([]);
		sender.close();
	},
);

test('a raw body above the default limit stays with the handler that streams it', async () => {
	const body = `received ${large}`;

	const sender = await post(
		'/stream',
		{
			...bearer(),
			'Content-Type': 'application/octet-stream',
			'Content-Length': String(body.length),
		},
		body.slice(0, 100),
	);

	await passed.promise;
	expect(steps).toEqual(['handler started']);
	await sender.write(body.slice(100));
	expect(await sender.status()).toBe(201);
	sender.close();
});

test('a body that never arrives ends at the deadline of its route', async () => {
	const sender = await post(
		'/late',
		{ ...bearer(), 'Content-Type': 'application/json', 'Content-Length': '20' },
		'{"title"',
	);

	await passed.promise;
	expect(await sender.status()).toBe(504);
	expect(steps).toEqual(['throttle']);
	expect(logs.map(({ message, context }) => [message, context?.status, context?.phase])).toEqual([
		['HTTP request completed', 504, 'body'],
	]);
	sender.close();
	expect((await fetch(new URL('/notes', server.url), { headers: bearer() })).status).toBe(200);
});

test('a client that leaves before its body is complete starts no work', async () => {
	const sender = await post(
		'/json',
		{ ...bearer(), 'Content-Type': 'application/json', 'Content-Length': '20' },
		'{"title"',
	);

	await passed.promise;
	sender.close();
	expect((await fetch(new URL('/notes', server.url), { headers: bearer() })).status).toBe(200);
	expect(steps).toEqual(['throttle']);
	expect(logs.map(({ context }) => [context?.status, context?.phase])).toContainEqual([
		499,
		'body',
	]);
});

test.each([
	['the lookup of its account', 'users'],
	['the lookup of its memberships', 'workspace_memberships'],
	['its handler', 'notes'],
])(
	'a request that loses its connection during %s is told that the database is unavailable',
	async (_name, relation) => {
		const answer = await fixture.admin.begin(async (admin) => {
			// The statement waits for this lock when its connection ends.
			await admin.unsafe(`LOCK TABLE ${relation} IN ACCESS EXCLUSIVE MODE`);
			const waiting = fetch(new URL('/notes', server.url), {
				headers: { Cookie: fixture.cookie },
			});

			for (;;) {
				const ended = await admin.unsafe(
					'SELECT pg_terminate_backend(pid) FROM pg_locks WHERE NOT granted AND relation = $1::regclass',
					[relation],
				);

				if (ended.length) {
					return waiting;
				}

				await Bun.sleep(5);
			}
		});

		expect([answer.status, answer.headers.get('retry-after')]).toEqual([503, null]);
		expect(await answer.text()).toContain('Database is temporarily unavailable.');
		expect((await fetch(new URL('/notes', server.url), { headers: bearer() })).status).toBe(200);
	},
);

test.each([
	['a token', bearer],
	['a session', () => ({ Cookie: fixture.cookie })],
])(
	'a request with %s that finds no free connection is told to come back',
	async (_name, headers) => {
		const held = fetch(new URL('/hold', server.url), { headers: bearer() });

		await holding.promise;
		const refused = await fetch(new URL('/notes', server.url), { headers: headers() });

		release.resolve();
		expect([refused.status, refused.headers.get('retry-after')]).toEqual([503, '1']);
		expect(await (await held).text()).toBe('held');
		expect((await fetch(new URL('/notes', server.url), { headers: bearer() })).status).toBe(200);
	},
);

test('a request whose login may open no connection is told that the database is unavailable', async () => {
	const { username } = new URL(fixture.counter.url);

	const request = () => fetch(new URL('/notes', server.url), { headers: bearer() });

	await fixture.admin.unsafe(`ALTER ROLE ${username} CONNECTION LIMIT 0`);

	try {
		await fixture.admin.unsafe(
			'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1',
			[username],
		);
		// The first request can still meet the connection that has ended.
		await request();
		logs.length = 0;
		const answer = await request();

		expect([answer.status, answer.headers.get('retry-after')]).toEqual([503, null]);
		expect(await answer.text()).toContain('Database is temporarily unavailable.');
	} finally {
		await fixture.admin.unsafe(`ALTER ROLE ${username} CONNECTION LIMIT -1`);
	}

	expect((await request()).status).toBe(200);
});
