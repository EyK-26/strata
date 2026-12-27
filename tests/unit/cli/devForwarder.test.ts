import { afterEach, describe, expect, test } from 'bun:test';
import { connect, createServer, type Socket } from 'node:net';

import { createDevForwarder, type DevForwarder, forwardAddress } from '#cli/devForwarder';

const stops: (() => unknown)[] = [];

afterEach(async () => {
	for (const stop of stops.splice(0).reverse()) {
		await stop();
	}
});

async function forwarder(holdMs?: number): Promise<DevForwarder> {
	const made = await createDevForwarder({ hostname: '127.0.0.1', port: 0 }, holdMs);

	stops.push(() => made.close());

	return made;
}

function upstream(port: number) {
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port,
		maxRequestBodySize: 64 * 1024 * 1024,
		async fetch(request, server) {
			const { pathname } = new URL(request.url);

			if (pathname === '/socket') {
				return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
			}

			if (pathname === '/events') {
				return new Response(
					new ReadableStream({
						async start(controller) {
							controller.enqueue('data: one\n\n');
							await Bun.sleep(20);
							controller.enqueue('data: two\n\n');
							controller.close();
						},
					}),
					{ headers: { 'content-type': 'text/event-stream' } },
				);
			}

			if (pathname === '/upload') {
				const body = await request.bytes();

				return new Response(`${body.length} ${Bun.hash(body)}`);
			}

			return new Response(`${pathname} for ${request.headers.get('host')}`);
		},
		websocket: {
			message(socket, message) {
				socket.send(`echo ${String(message)}`);
			},
		},
	});

	stops.push(() => server.stop(true));

	return server;
}

describe('the dev forwarder', () => {
	test('a request waits for the server, which sees the host the client named', async () => {
		const front = await forwarder();

		const url = `http://127.0.0.1:${front.port}`;

		const early = fetch(`${url}/early`);

		await Bun.sleep(40);
		const port = await front.next();

		await Bun.sleep(40);
		upstream(port);
		expect(await (await early).text()).toBe(`/early for 127.0.0.1:${front.port}`);
	});

	test('a restart holds new requests until the next server accepts them', async () => {
		const front = await forwarder();

		const url = `http://127.0.0.1:${front.port}`;

		const first = upstream(await front.next());

		await (await fetch(url)).text();
		front.hold();
		const held = fetch(`${url}/held`);

		await first.stop(true);
		upstream(await front.next());
		expect((await held).status).toBe(200);
	});

	test('a server that failed to start, or never came, is answered with 503', async () => {
		const front = await forwarder();

		const url = `http://127.0.0.1:${front.port}`;

		await front.next();
		const held = fetch(url);

		await Bun.sleep(40);
		front.fail();
		const refused = await held;

		expect(refused.status).toBe(503);
		expect(await refused.text()).toContain('The new code failed to start');
		expect((await fetch(url, { method: 'POST', body: 'x'.repeat(100_000) })).status).toBe(503);

		const impatient = await forwarder(30);

		expect((await fetch(`http://127.0.0.1:${impatient.port}`)).status).toBe(503);
	});

	test('WebSockets, server-sent events and large uploads pass through', async () => {
		const front = await forwarder();

		upstream(await front.next());
		const url = `http://127.0.0.1:${front.port}`;

		const socket = new WebSocket(`${url.replace('http', 'ws')}/socket`);

		const answered = new Promise((resolve, reject) => {
			socket.onopen = () => socket.send('hello');
			socket.onmessage = (event) => resolve(event.data);
			socket.onerror = reject;
		});

		expect(await answered).toBe('echo hello');
		socket.close();

		expect(await (await fetch(`${url}/events`)).text()).toBe('data: one\n\ndata: two\n\n');

		const upload = crypto.getRandomValues(new Uint8Array(65_536));

		const large = new Uint8Array(32 * 1024 * 1024);

		for (let offset = 0; offset < large.length; offset += upload.length) {
			large.set(upload, offset);
		}

		const stored = await fetch(`${url}/upload`, { method: 'POST', body: large });

		expect(await stored.text()).toBe(`${large.length} ${Bun.hash(large)}`);
	});

	/** A server of raw connections, and a client connected to it through the forwarder. */
	async function raw(onConnection: (socket: Socket) => void) {
		const front = await forwarder();

		const server = createServer({ allowHalfOpen: true }, (socket) => {
			socket.on('error', () => {});
			onConnection(socket);
		});

		const port = await front.next();

		await new Promise<void>((listening) => server.listen(port, '127.0.0.1', listening));
		const client = connect({ port: front.port, host: '127.0.0.1', allowHalfOpen: true });

		client.on('error', () => {});
		stops.push(() => {
			client.destroy();
			server.close();
		});
		await new Promise((resolve) => client.once('connect', resolve));

		return client;
	}

	test('a request whose head arrives in pieces reaches the server whole', async () => {
		const heads: string[] = [];

		const client = await raw((socket) => {
			let head = '';

			socket.on('data', (data) => {
				head += String(data);

				if (head.includes('\r\n\r\n')) {
					heads.push(head);
					socket.end('answered');
				}
			});
		});

		const answered = new Promise((resolve) => client.once('data', resolve));

		client.write('GET /pieces HTTP/1.1\r\n');
		await Bun.sleep(20);
		client.write('host: here\r\n\r\n');
		expect(String(await answered)).toBe('answered');
		expect(heads).toHaveLength(1);
		expect(heads[0]).toBe('GET /pieces HTTP/1.1\r\nconnection: close\r\nhost: here\r\n\r\n');
	});

	test('a client that ends its side still gets the answer', async () => {
		const client = await raw((socket) => {
			socket.resume();
			socket.on('end', () => setTimeout(() => socket.end('answered'), 20));
		});

		let answer = '';

		client.on('data', (data) => {
			answer += data;
		});
		client.end('question');
		await new Promise((resolve) => client.once('close', resolve));
		expect(answer).toBe('answered');
	});

	test('a connection that breaks on one side is closed on the other', async () => {
		const broken = await raw((socket) => socket.once('data', () => socket.resetAndDestroy()));

		let failure = '';

		broken.on('error', (error) => {
			failure = String(Reflect.get(error, 'code'));
		});

		const closed = new Promise((resolve) => broken.once('close', resolve));

		broken.resume();
		broken.write('request');
		await closed;
		// A reset stays one, so a response broken off does not read as finished.
		expect(failure).toBe('ECONNRESET');

		const served = Promise.withResolvers<void>();

		const gone = await raw((socket) => {
			socket.on('end', () => served.resolve());
			socket.once('data', () => gone.resetAndDestroy());
		});

		gone.write('request');
		await served.promise;
	});

	test('holding and the next server end the refusal of a server that failed', async () => {
		const front = await forwarder();

		const url = `http://127.0.0.1:${front.port}`;

		await front.next();
		front.fail();
		front.hold();
		let answered = false;

		const held = fetch(`${url}/held`).finally(() => {
			answered = true;
		});

		await Bun.sleep(40);
		expect(answered).toBe(false);
		front.fail();
		expect((await held).status).toBe(503);
		upstream(await front.next());
		expect((await fetch(`${url}/again`, { headers: { connection: 'close' } })).status).toBe(200);
	});

	test('a client that gives up while held is forgotten', async () => {
		const front = await forwarder();

		let requests = 0;

		const target = await front.next();

		const client = connect(front.port, '127.0.0.1');

		await new Promise((resolve) => client.once('connect', resolve));
		client.write('GET /held HTTP/1.1\r\nhost: here\r\n\r\n');
		await Bun.sleep(10);
		client.resetAndDestroy();
		await Bun.sleep(40);

		const server = Bun.serve({ port: target, fetch: () => new Response(String(++requests)) });

		try {
			await Bun.sleep(100);
			expect(requests).toBe(0);
		} finally {
			await server.stop(true);
		}
	});

	/** A connection that stays open, as a browser or `fetch` keeps one, and what it has read. */
	async function keptAlive(port: number) {
		const socket = connect(port, '127.0.0.1');

		const ended = Promise.withResolvers<void>();

		let read = '';

		socket.on('data', (data) => {
			read += data;
		});
		socket.on('end', () => ended.resolve());
		socket.on('error', () => ended.resolve());
		stops.push(() => socket.destroy());
		await new Promise((resolve) => socket.once('connect', resolve));

		return {
			send: (path: string) => socket.write(`GET ${path} HTTP/1.1\r\nhost: here\r\n\r\n`),
			read: () => read,
			ended: ended.promise,
		};
	}

	/** A server that names itself and records what reaches it. */
	function generation(name: string, port: number) {
		const seen: string[] = [];

		const slow = Promise.withResolvers<void>();

		const server = Bun.serve({
			hostname: '127.0.0.1',
			port,
			async fetch(request) {
				const { pathname } = new URL(request.url);

				seen.push(pathname);

				if (pathname === '/slow') {
					await slow.promise;
				}

				return new Response(`${name} ${pathname}`);
			},
		});

		stops.push(() => server.stop(true));

		return { server, seen, release: slow.resolve };
	}

	test('a connection carries one request, so none follows it to a server being replaced', async () => {
		const front = await forwarder();

		const old = generation('old', await front.next());

		const used = await keptAlive(front.port);

		used.send('/first');
		await used.ended;
		expect(used.read()).toContain('Connection: close');
		expect(used.read()).toEndWith('old /first');

		const inFlight = await keptAlive(front.port);

		inFlight.send('/slow');
		while (!old.seen.includes('/slow')) {
			await Bun.sleep(5);
		}

		front.hold();
		used.send('/again');
		const drained = old.server.stop(false);

		old.release();
		await inFlight.ended;
		await drained;
		expect(inFlight.read()).toContain('Connection: close');
		expect(inFlight.read()).toEndWith('old /slow');
		expect(old.seen).toEqual(['/first', '/slow']);
	});

	test('a restart waits for the requests a server has, up to a limit', async () => {
		const front = await forwarder();

		await front.settled(60_000);

		const old = generation('old', await front.next());

		const inFlight = await keptAlive(front.port);

		inFlight.send('/slow');
		while (!old.seen.includes('/slow')) {
			await Bun.sleep(5);
		}

		front.hold();
		await front.settled(20);
		expect(inFlight.read()).toBe('');

		const settled = front.settled(60_000);

		old.release();
		await settled;
		await inFlight.ended;
		expect(inFlight.read()).toEndWith('old /slow');
	});

	test('a connection opened before a restart sends its request to the next server', async () => {
		const front = await forwarder();

		const old = generation('old', await front.next());

		// One connection per phase of the restart, all opened while the old server is current.
		const stopping = await keptAlive(front.port);

		const gone = await keptAlive(front.port);

		const booting = await keptAlive(front.port);

		const listening = await keptAlive(front.port);

		await Bun.sleep(20);
		front.hold();
		stopping.send('/stopping');
		await Bun.sleep(40);
		await old.server.stop(true);
		gone.send('/gone');
		await Bun.sleep(40);
		const port = await front.next();

		booting.send('/booting');
		await Bun.sleep(40);
		expect([stopping.read(), gone.read(), booting.read()]).toEqual(['', '', '']);
		const next = generation('new', port);

		listening.send('/listening');

		for (const [client, path] of [
			[stopping, '/stopping'],
			[gone, '/gone'],
			[booting, '/booting'],
			[listening, '/listening'],
		] as const) {
			await client.ended;
			expect(client.read()).toEndWith(`new ${path}`);
		}

		expect(old.seen).toEqual([]);
		expect(next.seen.toSorted()).toEqual(['/booting', '/gone', '/listening', '/stopping']);
	});

	test('headers that arrive in pieces are read whole, and a connection unused is dropped', async () => {
		const front = await forwarder();

		generation('only', await front.next());

		const pieces = connect(front.port, '127.0.0.1');

		let answer = '';

		pieces.on('data', (data) => {
			answer += data;
		});
		const closed = new Promise((resolve) => pieces.once('close', resolve));

		pieces.write('GET /pieces HTTP/1.1\r\nho');
		await Bun.sleep(20);
		pieces.write('st: here\r\n\r\n');
		await closed;
		expect(answer).toContain('Connection: close');
		expect(answer).toEndWith('only /pieces');

		const unused = connect({ port: front.port, host: '127.0.0.1', allowHalfOpen: true });

		unused.resume();
		const dropped = new Promise((resolve) => unused.once('close', resolve));

		unused.end();
		await dropped;
	});

	test('a busy port is named', async () => {
		const front = await forwarder();

		await expect(createDevForwarder({ hostname: '127.0.0.1', port: front.port })).rejects.toThrow(
			`Cannot listen on 127.0.0.1:${front.port}`,
		);
	});

	test('only a loopback address is forwarded', () => {
		expect(forwardAddress({})).toEqual({ hostname: '127.0.0.1', port: 3000 });
		expect(forwardAddress({ HOST: 'localhost', PORT: '4000' })).toEqual({
			hostname: '127.0.0.1',
			port: 4000,
		});
		expect(forwardAddress({ HOST: '::1' })?.hostname).toBe('::1');
		expect(forwardAddress({ HOST: '0.0.0.0' })).toBeUndefined();
		expect(forwardAddress({ PORT: 'x' })).toBeUndefined();
		expect(forwardAddress({ PORT: '0' })).toBeUndefined();
	});
});
