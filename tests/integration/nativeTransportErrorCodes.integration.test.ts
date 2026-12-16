import { expect, test } from 'bun:test';

import { transportErrorCodes } from '@getstrata/core/mail/mailer';
import { listen, RedisClient, SQL } from 'bun';

test('a Redis connection closed by its peer supplies a safe diagnostic code', async () => {
	const peer = listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			data(socket) {
				socket.end();
			},
		},
	});

	const client = new RedisClient(`redis://127.0.0.1:${peer.port}`, {
		autoReconnect: false,
		maxRetries: 0,
	});

	try {
		const error = await client.send('PING', []).catch((failure: unknown) => failure);

		expect(error).toBeInstanceOf(Error);
		expect(transportErrorCodes(error)).toEqual(['ERR_REDIS_CONNECTION_CLOSED']);
	} finally {
		client.close();
		peer.stop(true);
	}
});

test('Bun SQL supplies safe connection codes for refused and closed connections', async () => {
	const started = Promise.withResolvers<void>();

	const peer = listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: { data: () => started.resolve() },
	});

	const url = `postgres://synthetic:synthetic@127.0.0.1:${peer.port}/synthetic`;

	const connected = new SQL({ url, connectionTimeout: 1 });

	const opening = connected`SELECT 1`.catch((failure: unknown) => failure);

	try {
		await Promise.race([started.promise, opening]);
		await connected.close({ timeout: 0 });
		const error = await opening;

		expect(error).toBeInstanceOf(Error);
		expect(transportErrorCodes(error)).toEqual(['ERR_POSTGRES_CONNECTION_CLOSED']);
	} finally {
		await connected.close({ timeout: 0 });
		peer.stop(true);
	}

	const refused = new SQL({ url, connectionTimeout: 1 });

	try {
		const error = await refused`SELECT 1`.catch((failure: unknown) => failure);

		expect(error).toBeInstanceOf(Error);
		expect(transportErrorCodes(error)).toEqual(['ERR_POSTGRES_CONNECTION_REFUSED']);
	} finally {
		await refused.close({ timeout: 0 });
	}
});
