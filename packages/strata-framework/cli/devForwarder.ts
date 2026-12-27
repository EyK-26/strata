/**
 * `bun strata dev` owns the application's port and pipes it to the server of the current code, so a
 * request sent while that server restarts waits for it instead of being refused.
 */
import { connect, createServer, type Server, type Socket } from 'node:net';

const HOLD_MS = 30_000;

const RETRY_MS = 15;

/** Past this, a header block is left to the server to refuse. */
const MAX_HEAD_BYTES = 64 * 1024;

const REQUEST_LINE = /^[!-~]+ [!-~]+ HTTP\/1\.[01]\r\n/;

const LOOPBACK = new Map([
	['', '127.0.0.1'],
	['127.0.0.1', '127.0.0.1'],
	['localhost', '127.0.0.1'],
	['::1', '::1'],
	['[::1]', '::1'],
]);

const FAILED = 'The new code failed to start; see the terminal of bun strata dev.\n';

interface ForwardAddress {
	readonly hostname: string;
	readonly port: number;
}

/**
 * The address to forward, unless HOST opens the server to other machines: the application
 * would then see every visitor as this one.
 */
function forwardAddress(
	environment: Readonly<Record<string, string | undefined>>,
): ForwardAddress | undefined {
	const hostname = LOOPBACK.get(environment.HOST?.trim().toLowerCase() ?? '');

	const port = Number(environment.PORT?.trim() || 3000);

	// Anything else is left to the server, which says what is wrong with it.
	return hostname && Number.isInteger(port) && port > 0 && port < 65_536
		? { hostname, port }
		: undefined;
}

function listen(server: Server, port: number, hostname: string): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, hostname, () => {
			const address = server.address();

			server.off('error', reject);
			resolve(typeof address === 'object' && address ? address.port : port);
		});
	});
}

/** Whether these bytes may be the start of an HTTP request whose headers are still arriving. */
function awaitsHeaders(received: Buffer): boolean {
	return (
		received.length < MAX_HEAD_BYTES &&
		!received.includes('\r\n\r\n') &&
		/^[A-Z]/.test(received.toString('latin1', 0, 1))
	);
}

/**
 * Asks the server to close the connection after this request. A kept-alive connection would
 * stay piped to a server that is being replaced; the next request on a new one waits for the
 * current server. An upgrade keeps its connection, and other protocols pass unchanged.
 */
function closingAfterRequest(received: Buffer): Buffer {
	const text = received.toString('latin1');

	const line = REQUEST_LINE.exec(text)?.[0];

	const headers = text.slice(0, text.indexOf('\r\n\r\n') + 2);

	return line === undefined || /\r\nupgrade:/i.test(headers)
		? received
		: Buffer.concat([
				received.subarray(0, line.length),
				Buffer.from('connection: close\r\n'),
				received.subarray(line.length),
			]);
}

async function freePort(): Promise<number> {
	const probe = createServer();

	const port = await listen(probe, 0, '127.0.0.1');

	await new Promise((closed) => probe.close(closed));

	return port;
}

async function createDevForwarder(address: ForwardAddress, holdMs = HOLD_MS) {
	/** The port of the current server; none while the next one has not been given one. */
	let target: number | undefined;

	let failed = false;

	let closed = false;

	const sockets = new Set<Socket>();

	/** Connections to a server, from the moment it was chosen. */
	const upstreams = new Set<Socket>();

	const track = (socket: Socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		socket.on('error', () => socket.destroy());
	};

	const refuse = (client: Socket) => {
		// The request is read and dropped: closing over unread bytes would reset the answer away.
		client.resume();
		client.end(
			`HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${FAILED.length}\r\nconnection: close\r\n\r\n${FAILED}`,
		);
	};

	// A client may end its side and still wait for the answer.
	const server = createServer({ allowHalfOpen: true }, (client) => {
		let received: Buffer = Buffer.alloc(0);

		let deadline = 0;

		track(client);

		const dial = () => {
			if (client.destroyed) {
				return;
			}

			if (failed || closed || Date.now() > deadline) {
				refuse(client);

				return;
			}

			if (target === undefined) {
				setTimeout(dial, RETRY_MS);

				return;
			}

			const upstream = connect(target, '127.0.0.1');

			upstreams.add(upstream);
			upstream.on('close', () => upstreams.delete(upstream));

			const unreachable = () => {
				upstream.destroy();
				setTimeout(dial, RETRY_MS);
			};

			upstream.once('error', unreachable);
			upstream.once('connect', () => {
				upstream.off('error', unreachable);
				track(upstream);
				// Either side ending or failing ends the other. A reset is passed on as one, so that a
				// response the application broke off does not read as a finished one.
				upstream.on('close', (broken) =>
					broken ? client.resetAndDestroy() : client.destroySoon(),
				);
				client.on('close', () => upstream.destroy());
				upstream.write(received);
				client.pipe(upstream);
				upstream.pipe(client);
			});
		};

		const unused = () => client.destroy();

		// The server is chosen when a request arrives, not when the connection opens: browsers
		// open connections ahead of their requests.
		const read = (chunk: Buffer) => {
			received = Buffer.concat([received, chunk]);

			if (awaitsHeaders(received)) {
				return;
			}

			client.off('data', read);
			client.off('end', unused);
			client.pause();
			received = closingAfterRequest(received);
			deadline = Date.now() + holdMs;
			dial();
		};

		client.on('data', read);
		client.on('end', unused);
	});

	const port = await listen(server, address.port, address.hostname).catch((error: unknown) => {
		throw new Error(
			`Cannot listen on ${address.hostname}:${address.port}: ${error instanceof Error ? error.message : String(error)}. Stop what uses the port, or set PORT.`,
			{ cause: error },
		);
	});

	return Object.freeze({
		port,
		/** The next server's port; requests wait until it accepts them. */
		async next(): Promise<number> {
			const selected = await freePort();

			failed = false;
			target = selected;

			return selected;
		},
		/** Stop sending requests to a server that is about to stop. */
		hold() {
			target = undefined;
			failed = false;
		},
		/** Resolves once no request is with a server, or after `limitMs`. */
		async settled(limitMs: number) {
			const deadline = Date.now() + limitMs;

			while (upstreams.size && Date.now() < deadline) {
				await Bun.sleep(RETRY_MS);
			}
		},
		/** The server did not start: answer what is held, and what follows, until the next one. */
		fail() {
			failed = true;
		},
		async close() {
			closed = true;

			const done = new Promise((resolve) => server.close(resolve));

			for (const socket of sockets) {
				socket.destroy();
			}

			await done;
		},
	});
}

type DevForwarder = Awaited<ReturnType<typeof createDevForwarder>>;

export type { DevForwarder, ForwardAddress };
export { createDevForwarder, forwardAddress };
