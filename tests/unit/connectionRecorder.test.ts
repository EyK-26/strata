import { expect, test } from 'bun:test';

import { createConnectionRecorder } from '../helpers/connectionRecorder';

/** More than the loopback socket buffers hold, so the relay's writes come up short. */
const SIZE = 16 * 1024 * 1024;

const payload = Buffer.from(Uint8Array.from({ length: SIZE }, (_, index) => index % 251));

/** Send the payload from `socket`, resuming each time it drains. */
function sender() {
	let sent = 0;

	return (socket: Bun.Socket<unknown>) => {
		while (sent < SIZE) {
			const written = socket.write(payload.subarray(sent));

			if (written <= 0) {
				return;
			}

			sent += written;
		}
	};
}

function collector() {
	const chunks: Buffer[] = [];

	let length = 0;

	const complete = Promise.withResolvers<Buffer>();

	return {
		complete: complete.promise,
		add(chunk: Buffer) {
			chunks.push(Buffer.from(chunk));
			length += chunk.length;

			if (length >= SIZE) {
				complete.resolve(Buffer.concat(chunks));
			}
		},
	};
}

test('a relay carries more than a socket takes at once, in both directions', async () => {
	const upstream = collector();

	const downstream = collector();

	const fromServer = sender();

	const fromClient = sender();

	const service = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open: fromServer,
			drain: fromServer,
			data: (_socket, chunk) => upstream.add(chunk),
		},
	});

	const url = `redis://127.0.0.1:${service.port}`;

	const recorder = createConnectionRecorder({ postgres: url, redis: url });

	const client = await Bun.connect({
		hostname: '127.0.0.1',
		port: Number(new URL(recorder.through(url)).port),
		socket: {
			open: fromClient,
			drain: fromClient,
			data: (_socket, chunk) => downstream.add(chunk),
		},
	});

	try {
		expect((await upstream.complete).equals(payload)).toBe(true);
		expect((await downstream.complete).equals(payload)).toBe(true);
	} finally {
		client.end();
		recorder.stop();
		service.stop(true);
	}
});

test('a service that refuses the connection closes the client', async () => {
	const refused = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } });

	const url = `redis://127.0.0.1:${refused.port}`;

	refused.stop(true);

	const recorder = createConnectionRecorder({ postgres: url, redis: url });

	const closed = Promise.withResolvers<boolean>();

	await Bun.connect({
		hostname: '127.0.0.1',
		port: Number(new URL(recorder.through(url)).port),
		socket: { data: () => {}, close: () => closed.resolve(true) },
	});

	try {
		expect(await closed.promise).toBe(true);
	} finally {
		recorder.stop();
	}
});
