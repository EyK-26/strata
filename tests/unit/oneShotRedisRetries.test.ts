import { afterEach, beforeEach, expect, test } from 'bun:test';

import { readRedisQueueDepth } from '@getstrata/core/queue/queueMetrics';
import { createRedisQueueQuarantine } from '@getstrata/core/queue/queueQuarantine';
import type { TCPSocketListener } from 'bun';

// A server that accepts and closes every connection: each reconnection attempt is one
// connection, and the command settles once the client gives up, so no timer races the I/O.
let listener: TCPSocketListener;

let connections = 0;

beforeEach(() => {
	connections = 0;
	listener = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(socket) {
				connections++;
				socket.end();
			},
			data() {},
		},
	});
});

afterEach(() => {
	listener.stop(true);
});

const commands: readonly [string, (url: string) => Promise<unknown>][] = [
	['queue depth', (url) => readRedisQueueDepth(url)],
	[
		'queue quarantine',
		async (url) => {
			const quarantine = createRedisQueueQuarantine({ redisUrl: url });

			try {
				return await quarantine.list();
			} finally {
				quarantine.close();
			}
		},
	],
];

for (const [name, run] of commands) {
	test(`${name} gives up after three reconnection attempts`, async () => {
		const failure = await run(`redis://127.0.0.1:${listener.port}`).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(failure).toMatchObject({ code: 'ERR_REDIS_CONNECTION_CLOSED' });
		expect(connections).toBe(4);
	});
}
