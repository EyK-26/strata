import { expect, test } from 'bun:test';

import { transportErrorCodes } from '@getstrata/core/mail/mailer';
import { listen, RedisClient, type Socket, SQL } from 'bun';

import { classifyPostgresFailure } from '../../src/core/database/errors';
import { databaseUnavailable } from '../../src/core/events/outbox/support';
import { postgresAdminTest, redisTest } from '../helpers/infrastructure';

/** A loopback peer that answers each read with `reply`, so each failure is a real client path. */
function peer(reply: (socket: Socket<undefined>, data: Buffer) => void) {
	return listen({ hostname: '127.0.0.1', port: 0, socket: { data: reply } });
}

async function redisFailure(
	url: string,
	options: ConstructorParameters<typeof RedisClient>[1] = {},
) {
	const client = new RedisClient(url, { autoReconnect: false, maxRetries: 0, ...options });

	try {
		return await client.send('PING', []).catch((failure: unknown) => failure);
	} finally {
		client.close();
	}
}

async function sqlFailure(url: string) {
	const sql = new SQL({ url, connectionTimeout: 2 });

	try {
		return await sql`SELECT 1`.catch((failure: unknown) => failure);
	} finally {
		await sql.close({ timeout: 0 });
	}
}

/** A Postgres AuthenticationRequest message with the given method code. */
function authenticationRequest(method: number, body = Buffer.alloc(0)): Buffer {
	const message = Buffer.alloc(9 + body.length);

	message.write('R', 0);
	message.writeInt32BE(8 + body.length, 1);
	message.writeInt32BE(method, 5);
	body.copy(message, 9);

	return message;
}

function expectCodes(error: unknown, codes: string[], secret?: string) {
	expect(error).toBeInstanceOf(Error);
	expect(transportErrorCodes(error)).toEqual(codes);

	if (secret) {
		expect(JSON.stringify(transportErrorCodes(error))).not.toContain(secret);
	}
}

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

redisTest('a rejected Redis password supplies the authentication code', async () => {
	const url = new URL(process.env.REDIS_URL ?? '');

	url.password = 'synthetic-wrong-password';
	expectCodes(await redisFailure(url.toString()), ['ERR_REDIS_AUTHENTICATION_FAILED']);
});

test('Redis connection, idle and TLS failures supply safe codes', async () => {
	const wrongPassword = peer((socket) =>
		socket.write('-WRONGPASS invalid username-password pair or user is disabled.\r\n'),
	);

	const silent = peer(() => {});

	// Answers the HELLO handshake, then never replies to the command.
	const idle = peer((socket, data) => {
		if (data.includes('HELLO')) {
			socket.write('%1\r\n$6\r\nserver\r\n$5\r\nredis\r\n');
		}
	});

	const plaintext = peer((socket) => socket.write('-ERR plaintext\r\n'));

	try {
		expectCodes(
			await redisFailure(`redis://:synthetic@127.0.0.1:${wrongPassword.port}`),
			['ERR_REDIS_AUTHENTICATION_FAILED'],
			'synthetic',
		);
		expectCodes(await redisFailure(`redis://127.0.0.1:${silent.port}`, { connectionTimeout: 50 }), [
			'ERR_REDIS_CONNECTION_TIMEOUT',
		]);
		expectCodes(await redisFailure(`redis://127.0.0.1:${idle.port}`, { idleTimeout: 50 }), [
			'ERR_REDIS_IDLE_TIMEOUT',
		]);
		expectCodes(
			await redisFailure(`rediss://127.0.0.1:${plaintext.port}`, { connectionTimeout: 2000 }),
			['EPROTO'],
		);
	} finally {
		for (const server of [wrongPassword, silent, idle, plaintext]) {
			server.stop(true);
		}
	}
});

test('Bun SQL TLS and authentication failures supply safe codes', async () => {
	let upgraded = false;

	const refusesSsl = peer((socket) => socket.write('N'));

	const brokenTls = peer((socket) => {
		socket.write(upgraded ? 'not a TLS handshake\n' : 'S');
		upgraded = true;
	});

	const gssOnly = peer((socket) => socket.write(authenticationRequest(7)));

	const unknownMethod = peer((socket) => socket.write(authenticationRequest(99)));

	const unknownSasl = peer((socket) =>
		socket.write(authenticationRequest(10, Buffer.from('SYNTHETIC-MECHANISM\0\0'))),
	);

	const url = (port: number, query = '') =>
		`postgres://synthetic:synthetic@127.0.0.1:${port}/db${query}`;

	try {
		expectCodes(await sqlFailure(url(refusesSsl.port, '?sslmode=require')), [
			'ERR_POSTGRES_TLS_NOT_AVAILABLE',
		]);
		expectCodes(await sqlFailure(url(brokenTls.port, '?sslmode=require')), ['EPROTO']);
		expectCodes(await sqlFailure(url(gssOnly.port)), [
			'ERR_POSTGRES_UNSUPPORTED_AUTHENTICATION_METHOD',
		]);
		expectCodes(await sqlFailure(url(unknownMethod.port)), [
			'ERR_POSTGRES_UNKNOWN_AUTHENTICATION_METHOD',
		]);
		expectCodes(await sqlFailure(url(unknownSasl.port)), ['ERR_POSTGRES_SASL_NO_KNOWN_MECHANISM']);
	} finally {
		for (const server of [refusesSsl, brokenTls, gssOnly, unknownMethod, unknownSasl]) {
			server.stop(true);
		}
	}
});

postgresAdminTest(
	'a login the server rejects (SQLSTATE class 28) has its own code and counts as an outage',
	async () => {
		const admin = new SQL(process.env.MIGRATION_DATABASE_URL ?? '');

		const role = `strata_auth_probe_${crypto.randomUUID().replaceAll('-', '')}`;

		const password = `probe-${crypto.randomUUID()}`;

		const login = (user: string, secret: string, database?: string) => {
			const url = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

			url.username = user;
			url.password = secret;

			if (database) {
				url.pathname = `/${database}`;
			}

			return url.toString();
		};

		try {
			await admin.unsafe(`CREATE ROLE ${role} NOLOGIN PASSWORD '${password}'`);

			const cases = [
				// Wrong password: 28P01.
				{ url: login(role, 'wrong-password'), sqlState: '28P01' },
				// The right password for a role that may not log in: 28000.
				{ url: login(role, password), sqlState: '28000' },
			];

			for (const { url, sqlState } of cases) {
				const failure = await sqlFailure(url);

				expect(failure).toMatchObject({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: sqlState });
				expectCodes(failure, ['ERR_POSTGRES_AUTHENTICATION_FAILED'], password);
				expect(classifyPostgresFailure(failure)).toEqual({
					kind: 'authentication',
					sqlState,
					transient: false,
				});
				expect(databaseUnavailable(failure)).toBe(true);
				expect(databaseUnavailable(new AggregateError([failure, failure]))).toBe(true);
			}

			// Other server errors keep the generic code and are not an outage.
			await admin.unsafe(`ALTER ROLE ${role} LOGIN`);
			const missingDatabase = await sqlFailure(login(role, password, `${role}_missing`));

			expect(missingDatabase).toMatchObject({ errno: '3D000' });
			expectCodes(missingDatabase, ['ERR_POSTGRES_SERVER_ERROR']);
			expect(classifyPostgresFailure(missingDatabase)?.kind).toBe('other');
			expect(databaseUnavailable(missingDatabase)).toBe(false);
		} finally {
			await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
			await admin.close();
		}
	},
);
