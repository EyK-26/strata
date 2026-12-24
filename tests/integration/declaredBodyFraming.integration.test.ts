import { describe, expect, test } from 'bun:test';

import { convertAppRoutesToBunRoutes, createWebServer } from '@getstrata/bootstrap/web/server';
import { PayloadTooLargeError } from '@getstrata/core/errors/http';

/** Send raw bytes and collect everything the server answers until it closes or goes quiet. */
async function exchange(port: number, bytes: string): Promise<string> {
	let received = '';

	const done = Promise.withResolvers<void>();

	let quiet: ReturnType<typeof setTimeout> | undefined;

	const socket = await Bun.connect({
		hostname: '127.0.0.1',
		port,
		socket: {
			data(_socket, chunk) {
				received += chunk.toString();
				clearTimeout(quiet);
				quiet = setTimeout(done.resolve, 150);
			},
			close: () => done.resolve(),
		},
	});

	socket.write(bytes);
	await done.promise;
	socket.end();

	return received;
}

function server(deadlineMs?: number) {
	const bodies: string[] = [];

	const failures: unknown[] = [];

	const failed = Promise.withResolvers<void>();

	const read = async (request: Request) => {
		try {
			bodies.push(new TextDecoder().decode(await request.arrayBuffer()));

			return new Response('ok');
		} catch (error) {
			failures.push(error);
			failed.resolve();
			throw error;
		}
	};

	const running = createWebServer({
		port: 0,
		env: { MAX_REQUEST_BODY_BYTES: '64' },
		native: { hostname: '127.0.0.1', development: false },
		requestDeadlineMs: deadlineMs,
		logger: { debug() {}, warn() {}, error() {}, info() {} },
		routes: { '/upload': { POST: read } },
	});

	return { running, port: Number(running.port), bodies, failures, failed: failed.promise };
}

const head = 'POST /upload HTTP/1.1\r\nHost: localhost\r\n';

describe('declared request body framing', () => {
	test('bytes past a declared length never reach the handler body', async () => {
		const { running, port, bodies } = server();

		try {
			const answer = await exchange(
				port,
				`${head}Content-Length: 5\r\n\r\nhello${'x'.repeat(200)}`,
			);

			expect(answer).toStartWith('HTTP/1.1 200');
			expect(bodies).toEqual(['hello']);
		} finally {
			running.stop(true);
		}
	});

	test.each([
		['conflicting', 'Content-Length: 5\r\nContent-Length: 50\r\n'],
		['chunked and declared', 'Content-Length: 5\r\nTransfer-Encoding: chunked\r\n'],
	])('%s framing headers are refused before the handler', async (_name, framing) => {
		const { running, port, bodies } = server();

		try {
			const answer = await exchange(port, `${head}${framing}\r\n5\r\nhello\r\n0\r\n\r\n`);

			expect(answer).toStartWith('HTTP/1.1 400');
			expect(bodies).toEqual([]);
		} finally {
			running.stop(true);
		}
	});

	test('a repeated equal length still bounds the body to that length', async () => {
		const { running, port, bodies } = server();

		try {
			const framing = 'Content-Length: 5\r\nContent-Length: 5\r\n';

			await exchange(port, `${head}${framing}\r\nhello${'x'.repeat(200)}`);
			expect(bodies).toEqual(['hello']);
		} finally {
			running.stop(true);
		}
	});

	test('a stalled declared upload meets the deadline and rejects the pending read', async () => {
		const { running, port, bodies, failures, failed } = server(200);

		try {
			const answer = await exchange(port, `${head}Content-Length: 20\r\n\r\nhello`);

			await failed;
			expect(answer).toStartWith('HTTP/1.1 504');
			expect(bodies).toEqual([]);
			expect(failures).toHaveLength(1);
			expect(failures[0]).toMatchObject({ name: 'TimeoutError' });
		} finally {
			running.stop(true);
		}
	});
});

/**
 * Send a request that overflows, wait for the answer, then keep sending: a server that closed
 * the connection answers once and never reads what follows.
 */
async function overflow(port: number, request: string, rest: string) {
	let received = '';

	const answered = Promise.withResolvers<void>();

	const closed = Promise.withResolvers<boolean>();

	const socket = await Bun.connect({
		hostname: '127.0.0.1',
		port,
		socket: {
			data(_socket, chunk) {
				received += chunk.toString();
				answered.resolve();
			},
			close: () => closed.resolve(true),
		},
	});

	socket.write(request);
	await answered.promise;
	socket.write(rest);

	const wasClosed = await Promise.race([closed.promise, Bun.sleep(2_000).then(() => false)]);

	socket.end();

	return { closed: wasClosed, statuses: received.match(/HTTP\/1\.1 \d+/g), received };
}

describe('a refused body closes the connection', () => {
	const next = 'GET /upload HTTP/1.1\r\nHost: localhost\r\n\r\n';

	test.each([
		['a declared length', 'Content-Length: 1000\r\n\r\nabc', `${'x'.repeat(997)}${next}`],
		[
			'a chunked body',
			`Transfer-Encoding: chunked\r\n\r\n100\r\n${'x'.repeat(256)}\r\n`,
			`0\r\n\r\n${next}`,
		],
	])('after %s over the limit', async (_name, first, rest) => {
		const { running, port, bodies } = server();

		try {
			const answer = await overflow(port, `${head}${first}`, rest);

			expect(answer.received).toContain('Connection: close');
			expect(answer.statuses).toEqual(['HTTP/1.1 413']);
			expect(answer.closed).toBe(true);
			expect(bodies).toEqual([]);
		} finally {
			running.stop(true);
		}
	});

	test('also when the handler refuses it, as upload parsers do', async () => {
		const running = createWebServer({
			port: 0,
			native: { hostname: '127.0.0.1', development: false },
			logger: { debug() {}, warn() {}, error() {}, info() {} },
			routes: {
				'/upload': {
					POST: () => {
						throw new PayloadTooLargeError('Upload exceeds its byte limit.');
					},
				},
			},
		});

		try {
			const answer = await overflow(
				Number(running.port),
				`${head}Content-Length: 10\r\n\r\nabc`,
				`${'x'.repeat(7)}${next}`,
			);

			expect(answer.statuses).toEqual(['HTTP/1.1 413']);
			expect(answer.closed).toBe(true);
		} finally {
			running.stop(true);
		}
	});
});

describe('a length that no socket framed', () => {
	/** A body far over the limit behind a `Content-Length` of one byte. */
	function lying(chunk = 32) {
		let pulled = 0;

		const body = new ReadableStream<Uint8Array>({
			pull(source) {
				pulled++;

				if (pulled > 100) {
					source.close();
				} else {
					source.enqueue(new Uint8Array(chunk));
				}
			},
		});

		const request = new Request('http://localhost/upload', {
			method: 'POST',
			headers: { 'content-length': '1' },
			body,
		});

		return { request, pulled: () => pulled };
	}

	test('is counted chunk by chunk through server.fetch', async () => {
		let read = 0;

		const running = createWebServer({
			port: 0,
			env: { MAX_REQUEST_BODY_BYTES: '64' },
			native: { hostname: '127.0.0.1', development: false },
			logger: { debug() {}, warn() {}, error() {}, info() {} },
			handle: async (request) => {
				read = (await request.arrayBuffer()).byteLength;

				return new Response('ok');
			},
		});

		try {
			const { request, pulled } = lying();

			expect((await running.fetch(request)).status).toBe(413);
			expect(pulled()).toBeLessThan(10);
			expect(read).toBe(0);
		} finally {
			running.stop(true);
		}
	});

	test('is counted when exported route handlers are given a server object', async () => {
		const routes = convertAppRoutesToBunRoutes({
			'/upload': { POST: async (request: Request) => new Response(await request.arrayBuffer()) },
		});

		const host = { requestIP: () => ({ address: '127.0.0.1' }), timeout() {} };

		const { request, pulled } = lying(65_536);

		const response = await routes['/upload']?.(request, host as never);

		expect(response?.status).toBe(413);
		// The default limit is sixteen such chunks.
		expect(pulled()).toBeLessThan(30);
	});
});
