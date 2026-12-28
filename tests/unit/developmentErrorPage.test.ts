import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { PersistenceError } from '#core/database/errors';
import { ForbiddenError, HttpError, ValidationError } from '#core/errors/http';
import { runWithRequestMeta } from '#core/http/requestMetaContext';
import { withErrorHandling } from '#core/http/response';
import { createSecurityHeadersMiddleware } from '#core/http/securityHeadersMiddleware';
import { appLogger } from '#core/logging/logger';

import { inProcess } from '../helpers/openServer';

/** The page every environment but local and development answers, byte for byte. */
const genericPage = (message: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Server Error</title>
    
  </head>
  <body>
    <header class="site-header">
      <a class="brand" href="/">Home</a>
    </header>
    <main class="site-main">
      <section class="page-header">
        <h1>Server Error</h1>
        <p>${message}</p>
        
        
      </section>
    </main>
  </body>
</html>
`;

type Environment = Record<string, string | undefined>;

let root = '';

let outside = '';

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-error-root-'));
	outside = await mkdtemp(join(tmpdir(), 'strata-error-outside-'));
});

afterAll(async () => {
	await rm(root, { force: true, recursive: true });
	await rm(outside, { force: true, recursive: true });
});

/** Request a route that throws `error` from an application configured by `environment`. */
async function fail(
	environment: Environment,
	error: unknown,
	request: {
		accept?: string;
		url?: string;
		headers?: Record<string, string>;
		body?: string;
		renderJsonError?: () => unknown;
	} = {},
) {
	const route = withErrorHandling(
		() => {
			throw error;
		},
		{ enabled: true },
	);

	const handle = inProcess({
		applicationRoot: root,
		renderJsonError: request.renderJsonError,
		env: { FRONTEND_MODE: 'react', ...environment },
		routes: {
			'/items/:id': { GET: route, POST: route },
		},
	});

	const logged = spyOn(appLogger, 'error').mockImplementation(() => {});

	try {
		const response = await handle(
			new Request(request.url ?? 'http://localhost/items/7', {
				method: request.body === undefined ? 'GET' : 'POST',
				headers: {
					accept: request.accept ?? 'text/html',
					'x-request-id': 'request-1',
					...request.headers,
				},
				body: request.body,
			}),
		);

		return { response, text: await response.text(), logged: logged.mock.calls.slice() };
	} finally {
		logged.mockRestore();
	}
}

/** An error whose stack names `frames`, so excerpts do not depend on where tests run. */
function errorAt(message: string, ...frames: string[]): Error {
	const error = new Error(message);

	error.stack = [`Error: ${message}`, ...frames.map((frame) => `    at ${frame}`)].join('\n');

	return error;
}

const local = { APP_ENV: 'local' };

describe('outside local and development', () => {
	test.each([
		['production', { APP_ENV: 'production' }, 'Something went wrong.'],
		['staging', { APP_ENV: 'staging' }, 'Something went wrong.'],
		['test', { APP_ENV: 'test' }, 'Internal server error.'],
		['unset', {}, 'Something went wrong.'],
		['NODE_ENV alone', { NODE_ENV: 'development' }, 'Internal server error.'],
		['ci', { APP_ENV: 'ci' }, 'Internal server error.'],
		['dev', { APP_ENV: 'dev' }, 'Internal server error.'],
		['a typo', { APP_ENV: 'locl' }, 'Something went wrong.'],
		['local in production', { APP_ENV: 'local', NODE_ENV: 'production' }, 'Something went wrong.'],
	] as const)('the %s environment answers the generic responses', async (_name, env, message) => {
		const error = new Error('<script>alert(1)</script> secret detail');

		const page = await fail(env, error);

		expect(page.response.status).toBe(500);
		expect(page.text).toBe(genericPage(message));
		expect([...page.response.headers]).toEqual([
			['cache-control', 'no-store'],
			['content-type', 'text/html; charset=utf-8'],
			['x-request-id', 'request-1'],
		]);

		const json = await fail(env, error, { accept: 'application/json' });

		expect(json.text).toBe('{"error":"Internal server error.","code":"internal_error"}');
		expect([...json.response.headers]).toEqual([
			['cache-control', 'no-store'],
			['content-type', 'application/json;charset=utf-8'],
			['x-request-id', 'request-1'],
		]);
	});
});

describe('in local and development', () => {
	test.each(['local', 'development', ' Local '])('APP_ENV=%s shows the failure', async (name) => {
		const page = await fail({ APP_ENV: name }, new TypeError('cannot read the thing'));

		expect(page.response.status).toBe(500);
		expect(page.text).toContain('<h1>TypeError</h1>');
		expect(page.text).toContain('cannot read the thing');
		expect(page.text).toContain('GET /items/7');
		expect(page.text).toContain('/items/:id');
		expect(page.text).toContain('request-1');
	});

	test('the page has no script, a strict policy and the security headers', async () => {
		const { response, text } = await fail(local, new Error('boom'));

		const policy = response.headers.get('content-security-policy') ?? '';

		const nonce = /style-src 'nonce-([^']+)'/.exec(policy)?.[1];

		expect(policy).toStartWith("default-src 'none'; ");
		expect(policy).not.toContain('script-src');
		expect(text).toContain(`<style nonce="${nonce}">`);
		expect(text).not.toContain('<script');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
		expect(response.headers.get('x-frame-options')).toBe('DENY');
		expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	test('every dynamic string is escaped', async () => {
		const attack = '<script>alert("x")</script>';

		const error = errorAt(attack, `${attack} (${root}/<img src=x>.ts:1:1)`);

		error.name = attack;
		error.cause = new Error(attack);
		const { text } = await fail(local, error, {
			url: 'http://localhost/items/%3Cscript%3E',
			headers: { 'x-request-id': '<b>id</b>' },
		});

		expect(text).not.toContain('<script');
		expect(text).not.toContain('<img');
		expect(text).not.toContain('<b>id');
		expect(text).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
	});

	test('shows no environment values, header values, cookies, query or body', async () => {
		const secret = 'sekret-value-93871';

		const env = { ...local, APP_KEY: secret, DATABASE_URL: `postgres://u:${secret}@db/x` };

		const request = {
			url: `http://localhost/items/7?token=${secret}`,
			headers: {
				cookie: `session=${secret}`,
				authorization: `Bearer ${secret}`,
				'x-secret': secret,
				'content-type': 'text/plain',
			},
			body: secret,
		};

		for (const accept of ['text/html', 'application/json']) {
			const { text } = await fail(env, new Error('boom'), { ...request, accept });

			expect(text).toContain('boom');
			expect(text).not.toContain(secret);
		}
	});

	test('excerpts the lines around each application frame', async () => {
		const source = Array.from({ length: 20 }, (_, index) => `const line${index + 1} = '<b>';`);

		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/a.ts'), source.join('\n'));

		const { text } = await fail(
			local,
			errorAt(
				'boom',
				`handler (${root}/src/a.ts:10:3)`,
				`run (${root}/node_modules/dep/index.js:1:1)`,
				`${root}/node_modules/dep/index.js:2:1`,
				'native (native)',
			),
		);

		expect(text).toContain('src/a.ts:10');
		expect(text).toContain('<mark>10 | const line10 = &#x27;&lt;b&gt;&#x27;;</mark>');
		expect(text).toContain(' 5 | const line5 ');
		expect(text).toContain('15 | const line15 ');
		expect(text).not.toContain('const line4 ');
		expect(text).not.toContain('const line16 ');
		expect(text).toContain('<summary>3 dependency and runtime frames</summary>');
	});

	test('excerpts at most ten frames', async () => {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/many.ts'), 'export {};\n');
		const frames = Array.from({ length: 12 }, () => `fn (${root}/src/many.ts:1:1)`);

		const { text } = await fail(local, errorAt('boom', ...frames));

		expect(text.match(/<pre>/g)).toHaveLength(10);
		expect(text.match(/src\/many\.ts:1</g)).toHaveLength(12);
	});

	test('masks credentials as the log does, on the page and in JSON', async () => {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/db.ts'), "const url = 'postgres://app:excerpt-pw@db/x';\n");
		const error = errorAt(
			'no route to postgres://app:url-pw@host/db password=assigned-pw',
			`connect password=name-pw (${root}/src/db.ts:1:1)`,
		);

		error.cause = new Error('upstream refused Authorization: Bearer bearer-token');

		for (const accept of ['text/html', 'application/json']) {
			const { text } = await fail(local, error, { accept });

			expect(text).toContain('[redacted]');

			for (const secret of ['url-pw', 'assigned-pw', 'name-pw', 'bearer-token', 'excerpt-pw']) {
				expect(text).not.toContain(secret);
			}
		}
	});

	test('reads a bounded part of each stack row and of the stack', async () => {
		const error = new Error('boom');

		error.stack = [
			'Error: boom',
			...Array.from({ length: 3 }, () => `    at filler${'x'.repeat(990)} (native)`),
			`    at ${' ('.repeat(100_000)}`,
			'    at beyondTheCap (native)',
		].join('\n');

		const { text } = await fail(local, error, { accept: 'application/json' });

		const frames: { function: string }[] = JSON.parse(text).debug.frames;

		expect(frames.length).toBeGreaterThan(1);
		expect(frames.every((frame) => frame.function.length <= 1000)).toBe(true);
		expect(frames.map((frame) => frame.function)).not.toContain('beyondTheCap');
	});

	test('takes no frame from the lines of a message changed after the error was made', async () => {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/secret.ts'), 'const marker = "must-not-be-shown";\n');
		await writeFile(join(root, 'src/real.ts'), 'export {};\n');
		const request = `x\n    at x (${root}/src/secret.ts:1:1)`;

		const error = errorAt(`bad input ${request}`, `real (${root}/src/real.ts:1:1)`);

		// V8 and JavaScriptCore keep the stack of the message the error was made with.
		error.stack = `Error: bad input ${request}\n    at real (${root}/src/real.ts:1:1)`;
		error.message = 'rejected';

		const { text } = await fail(local, error);

		expect(text).toContain('src/real.ts:1');
		expect(text).not.toContain('must-not-be-shown');
	});

	test('keeps every frame after a message of several lines', async () => {
		const error = errorAt(
			'first\n\n    at not (a-frame:1:1)\nlast',
			'one (native)',
			'two (native)',
		);

		const { text } = await fail(local, error, { accept: 'application/json' });

		expect(JSON.parse(text).debug.frames).toEqual([{ function: 'one' }, { function: 'two' }]);
	});

	test('shows what an AggregateError collected, within the same cap as causes', async () => {
		const inner = Array.from({ length: 20 }, (_, index) => new Error(`part ${index}`));

		const error = new AggregateError(inner, 'several');

		const { text } = await fail(local, error, { accept: 'application/json' });

		const causes: { message: string }[] = JSON.parse(text).debug.causes;

		expect(causes.map((cause) => cause.message)).toEqual(inner.slice(0, 8).map((e) => e.message));
		expect((await fail(local, error)).text).toContain('part 0');
	});

	test('an AggregateError that will not list its errors is still described', async () => {
		const error = new AggregateError([], 'several');

		Object.defineProperty(error, 'errors', {
			get() {
				throw new Error('unreadable');
			},
		});

		const { text } = await fail(local, error, { accept: 'application/json' });

		expect(JSON.parse(text).debug).toMatchObject({ message: 'several', causes: [] });
	});

	test('shows no source for a stack that does not open with the current message', async () => {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/stolen.ts'), 'const marker = "must-not-be-shown";\n');
		const error = new Error(`evil\n    at stolen (${root}/src/stolen.ts:1:1)`);

		// Reading it first fixes the stack to the message the error was made with.
		expect(error.stack).toContain('evil');
		error.message = `wrapped: ${error.message}`;

		const { text } = await fail(local, error);

		expect(text).toContain('wrapped: evil');
		expect(text).not.toContain('must-not-be-shown');
	});

	test('masks a password without a user name, and the file of a frame', async () => {
		const error = errorAt(
			'no route to redis://:redis-pw@host/0, see http://h:80/x@y',
			'load (http://user:frame-pw@host/x.ts:1:2)',
		);

		for (const accept of ['text/html', 'application/json']) {
			const { text } = await fail(local, error, { accept });

			expect(text).toContain('http://h:80/x@y');
			expect(text).not.toContain('redis-pw');
			expect(text).not.toContain('frame-pw');
		}
	});

	test('reads only source files inside the application root', async () => {
		const marker = 'must-not-be-shown';

		await mkdir(join(root, 'src'), { recursive: true });
		await mkdir(join(root, 'node_modules/dep'), { recursive: true });
		await writeFile(join(outside, 'secret.ts'), marker);
		await writeFile(join(root, '.env'), marker);
		await writeFile(join(root, 'src/data.json'), marker);
		await writeFile(join(root, 'node_modules/dep/index.ts'), marker);
		await writeFile(join(root, 'src/large.ts'), `${marker}\n${'x'.repeat(1_100_000)}`);
		await symlink(join(outside, 'secret.ts'), join(root, 'src/link.ts'));
		await symlink(outside, join(root, 'src/linked'), 'dir');
		await symlink(join(root, '.env'), join(root, 'src/env.ts'));
		await symlink(join(root, 'node_modules/dep/index.ts'), join(root, 'src/dep.ts'));

		const frames = [
			join(outside, 'secret.ts'),
			`${root}/src/../../${outside.split('/').at(-1)}/secret.ts`,
			pathToFileURL(join(outside, 'secret.ts')).href,
			join(root, '.env'),
			join(root, 'src/data.json'),
			join(root, 'node_modules/dep/index.ts'),
			join(root, 'src/large.ts'),
			join(root, 'src/link.ts'),
			join(root, 'src/linked/secret.ts'),
			join(root, 'src/env.ts'),
			join(root, 'src/dep.ts'),
			join(root, 'src/missing.ts'),
			join(root, 'src'),
		].map((file) => `fn (${file}:1:1)`);

		const { response, text } = await fail(local, errorAt('boom', ...frames));

		expect(response.status).toBe(500);
		expect(text).toContain('<h1>Error</h1>');
		expect(text).toContain('src/missing.ts:1');
		expect(text).not.toContain(marker);
		expect(text).not.toContain('<pre>');
	});

	test('reads the frames of a real throw', async () => {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(
			join(root, 'src/thrower.ts'),
			'export function explode(): never {\n\tthrow new Error("from a real file");\n}\n',
		);
		const { explode } = await import(join(root, 'src/thrower.ts'));

		let error: unknown;

		try {
			explode();
		} catch (caught) {
			error = caught;
		}

		const { text } = await fail(local, error);

		expect(text).toContain('src/thrower.ts:2');
		expect(text).toContain('<mark>2 | \tthrow new Error(&quot;from a real file&quot;);</mark>');
	});

	test('shows the cause chain, without looping on a cycle', async () => {
		const inner = new RangeError('inner reason');

		const error = new Error('outer', { cause: inner });

		inner.cause = error;
		const { text } = await fail(local, error);

		expect(text).toContain('Caused by');
		expect(text.match(/inner reason/g)).toHaveLength(1);

		const json = await fail(local, error, { accept: 'application/json' });

		expect(JSON.parse(json.text).debug.causes).toEqual([
			{ name: 'RangeError', message: 'inner reason' },
		]);
	});

	test('JSON requests get the normal body and a debug object without source', async () => {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/b.ts'), 'const sourceText = 1;');
		const error = errorAt('boom', `handler (${root}/src/b.ts:1:7)`);

		const { response, text } = await fail(local, error, { accept: 'application/json' });

		expect(response.status).toBe(500);
		expect(JSON.parse(text)).toEqual({
			code: 'internal_error',
			error: 'Internal server error.',
			debug: {
				name: 'Error',
				message: 'boom',
				causes: [],
				frames: [{ function: 'handler', file: 'src/b.ts', line: 1, column: 7 }],
			},
		});
		expect(text).not.toContain('sourceText');

		const custom = await fail(local, error, {
			accept: 'application/json',
			renderJsonError: () => ({ failure: true }),
		});

		expect(JSON.parse(custom.text)).toMatchObject({ failure: true, debug: { message: 'boom' } });

		const list = await fail(local, error, {
			accept: 'application/json',
			renderJsonError: () => ['failure'],
		});

		expect(list.text).toBe('["failure"]');
	});

	test('a deliberate client refusal keeps its own response', async () => {
		for (const error of [
			new ForbiddenError('No.'),
			new ValidationError('Invalid.', { name: ['Required.'] }),
			new HttpError(404, 'Gone.'),
		]) {
			const shown = await fail(local, error);

			const production = await fail({ APP_ENV: 'test' }, error);

			expect(shown.text).toBe(production.text);
			const json = await fail(local, error, { accept: 'application/json' });

			expect(json.text).not.toContain('debug');
		}
	});

	test('a database failure shows what the framework knows about it', async () => {
		const missing = Object.assign(new Error('relation "widgets" does not exist'), {
			name: 'PostgresError',
			code: 'ERR_POSTGRES_SERVER_ERROR',
			errno: '42P01',
		});

		const page = await fail(local, missing);

		expect(page.text).toContain('The database schema is behind the application');
		expect(page.text).toContain('bun strata migrate');
		const json = await fail(local, missing, { accept: 'application/json' });

		expect(JSON.parse(json.text).debug.hint).toContain('bun strata migrate');
		expect(json.logged[0]?.[1]).toMatchObject({
			hint: expect.stringContaining('bun strata migrate'),
		});
		const production = await fail({ APP_ENV: 'production' }, missing);

		expect(production.logged[0]?.[1]).not.toHaveProperty('hint');
	});

	const postgres = (errno: string, message = 'refused', code = 'ERR_POSTGRES_SERVER_ERROR') =>
		Object.assign(new Error(message), { code, errno });

	const redis = (code: string) => Object.assign(new Error('redis'), { code });

	test.each([
		[
			'a missing privilege',
			postgres('42501', 'permission denied for table a'),
			'lacks a privilege',
		],
		[
			'a row-level security refusal',
			postgres('42501', 'new row violates row-level security policy'),
			'Row-level security refused',
		],
		['a rejected login', postgres('28P01'), 'PostgreSQL rejected the login'],
		['a lost connection', postgres('08006'), 'Cannot connect to PostgreSQL'],
		[
			'a server without a free connection',
			postgres('53300'),
			'PostgreSQL has no free connection. Lower DB_POOL_MAX or raise max_connections.',
		],
		[
			'a wait for a connection',
			postgres('', 'timed out', 'ERR_POSTGRES_POOL_TIMEOUT'),
			'raise DB_POOL_MAX; otherwise check that PostgreSQL answers',
		],
		['a wrapped database failure', new Error('outer', { cause: postgres('42703') }), 'behind'],
		['rejected Redis credentials', redis('ERR_REDIS_INVALID_PASSWORD'), 'Redis rejected'],
		['a closed Redis connection', redis('ERR_REDIS_CONNECTION_CLOSED'), 'Cannot connect to Redis'],
		[
			'a committed write with a failed follow-up',
			new PersistenceError('DATABASE_POST_COMMIT_FAILED', { data: 'committed' }),
			'Do not repeat the request',
		],
	])('hints at the fix for %s', async (_name, error, hint) => {
		const { text } = await fail(local, error, { accept: 'application/json' });

		expect(JSON.parse(text).debug.hint).toContain(hint);
	});

	test('gives no hint for a failure it does not recognise', async () => {
		for (const error of [postgres('XX000'), redis('ERR_REDIS_OTHER'), new Error('boom')]) {
			const { text } = await fail(local, error, { accept: 'application/json' });

			expect(JSON.parse(text).debug).not.toHaveProperty('hint');
		}
	});

	test('leaves out what it cannot read', async () => {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/short.ts'), 'export {};\n');
		const unprintable = {
			toString: () => {
				throw new Error('hostile');
			},
		};

		const error = errorAt('boom', 'a (file://elsewhere/x.ts:1:1)', `b (${root}/src/short.ts:40:1)`);

		error.cause = { message: unprintable };
		const page = await fail(local, error);

		expect(page.text).toContain('[unreadable]');
		expect(page.text).toContain('src/short.ts:40');
		expect(page.text).not.toContain('<pre>');
	});

	test('keeps the generic responses when describing the failure throws', async () => {
		const hostile = new Proxy(
			{},
			{
				getOwnPropertyDescriptor: () => {
					throw new Error('hostile');
				},
			},
		);

		const error = new Error('boom', { cause: hostile });

		const page = await fail(local, error);

		expect(page.text).toContain('<title>Server Error</title>');

		const json = await fail(local, error, { accept: 'application/json' });

		expect(json.text).toBe('{"error":"Internal server error.","code":"internal_error"}');
	});

	test('the status and the log line are those of production', async () => {
		const error = new Error('boom');

		const shown = await fail(local, error);

		const production = await fail({ APP_ENV: 'production' }, error);

		expect(shown.response.status).toBe(production.response.status);
		expect(shown.logged).toEqual(production.logged);
		expect(shown.logged).toHaveLength(1);
	});

	test('a failure that cannot be described still answers', async () => {
		const hostile = () => {
			throw new Error('hostile');
		};

		const errors: unknown[] = [
			Object.defineProperties(new Error('x'), {
				name: { get: hostile },
				message: { get: hostile },
				stack: { get: hostile },
				cause: { get: hostile },
			}),
			Object.assign(new Error('x'), { stack: 42, cause: 'a string cause' }),
			'a thrown string',
			null,
		];

		for (const error of errors) {
			for (const accept of ['text/html', 'application/json']) {
				const { response } = await fail(local, error, { accept });

				expect(response.status).toBe(500);
			}
		}
	});

	test('a page that fails to render falls back to the generic one', async () => {
		const renderer = spyOn(Bun, 'escapeHTML').mockImplementationOnce(() => {
			throw new Error('renderer broke');
		});

		try {
			const { response, text } = await fail(local, new Error('boom'));

			expect(response.status).toBe(500);
			expect(text).toContain('<title>Server Error</title>');
			expect(response.headers.get('content-security-policy')).toBeNull();
		} finally {
			renderer.mockRestore();
		}
	});

	test('the security headers middleware keeps the policy of the page', async () => {
		const stack = createSecurityHeadersMiddleware({ frontendMode: 'react' });

		const request = new Request('http://localhost/', { headers: { accept: 'text/html' } });

		const logged = spyOn(appLogger, 'error').mockImplementation(() => {});

		try {
			const response = await runWithRequestMeta(
				{ ipAddress: null, userAgent: null, developmentErrors: { root } },
				() =>
					stack(request, () =>
						withErrorHandling(
							async (_request: Request) => {
								throw new Error('boom');
							},
							{ enabled: true },
						)(request),
					),
			);

			expect(response.headers.get('content-security-policy')).toStartWith("default-src 'none'; ");
		} finally {
			logged.mockRestore();
		}
	});
});
