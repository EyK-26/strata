import { expect, test } from 'bun:test';

import {
	assertRedisServerVersion,
	MINIMUM_REDIS_VERSION,
	redisReplyVersion,
} from '../../src/bootstrap/redisServerVersion';
import { startFakeRedisServer } from '../helpers/fakeRedisServer';

function clientReplying(send: () => Promise<unknown>) {
	let closed = 0;

	return {
		connect: () => ({
			send,
			close: () => {
				closed++;
			},
		}),
		closed: () => closed,
	};
}

test('the minimum is the latest stable release, 8.12', () => {
	expect(MINIMUM_REDIS_VERSION).toEqual({ major: 8, minor: 12 });
	expect(Object.isFrozen(MINIMUM_REDIS_VERSION)).toBe(true);
});

test('supported servers boot without a warning and close the check connection', async () => {
	for (const version of ['8.12.0', '8.12', '8.12.2', '8.13.0', '9.0.0', '10.0.0-rc1']) {
		const warnings: string[] = [];

		const client = clientReplying(async () => ({ server: 'redis', version }));

		await assertRedisServerVersion('redis://unused', {
			connect: client.connect,
			warn: (message) => warnings.push(message),
		});
		expect(warnings, version).toEqual([]);
		expect(client.closed(), version).toBe(1);
	}
});

test('older servers refuse the boot with the version they report', async () => {
	for (const [version, found] of [
		['8.11.9', '8.11'],
		['8.0.1', '8.0'],
		['7.4.12', '7.4'],
		['7.0.15', '7.0'],
		['6.2.24', '6.2'],
		['6.9.9', '6.9'],
		['5.0.14', '5.0'],
	] as const) {
		const client = clientReplying(async () => ({ server: 'redis', version }));

		await expect(
			assertRedisServerVersion('redis://unused', { connect: client.connect, warn: () => {} }),
		).rejects.toThrow(
			`The Redis server behind REDIS_URL is ${found}; Strata requires Redis 8.12 or newer.`,
		);
		expect(client.closed(), version).toBe(1);
	}
});

test('a server without HELLO is older than 6.0 and refuses the boot', async () => {
	const client = clientReplying(async () => {
		throw new Error('ERR unknown command `HELLO`, with args beginning with: ');
	});

	await expect(
		assertRedisServerVersion('redis://unused', { connect: client.connect, warn: () => {} }),
	).rejects.toThrow('is older than 6.0; Strata requires Redis 8.12 or newer.');
	expect(client.closed()).toBe(1);
});

test('an unreachable, stalled, denied or silent server only warns', async () => {
	for (const [index, send] of [
		async () => {
			throw new Error('Connection closed');
		},
		async () => {
			throw 'not an error';
		},
		async () => {
			throw new Error("NOPERM this user has no permissions to run the 'hello' command");
		},
		async () => new Promise<never>(() => {}),
		async () => null,
		async () => 'OK',
		async () => ({ server: 'redis' }),
		async () => ({ version: 7 }),
		async () => ({ version: 'unknown' }),
	].entries()) {
		const warnings: string[] = [];

		const client = clientReplying(send);

		await assertRedisServerVersion('redis://unused', {
			connect: client.connect,
			timeoutMs: 5,
			warn: (message) => warnings.push(message),
		});
		const detail = index === 3 ? ' (ERR_REDIS_CONNECTION_TIMEOUT)' : '';

		expect(warnings).toEqual([`Redis server version could not be checked at boot${detail}.`]);
		expect(client.closed()).toBe(1);
	}
});

test('a connection that cannot be created only warns', async () => {
	const warnings: string[] = [];

	await assertRedisServerVersion('redis://unused', {
		connect: () => {
			throw new Error('invalid URL');
		},
		warn: (message) => warnings.push(message),
	});
	expect(warnings).toEqual(['Redis server version could not be checked at boot.']);
});

test('the default client reads the version a real RESP server reports', async () => {
	for (const [version, outcome] of [
		['6.2.24', 'refused'],
		['8.11.3', 'refused'],
		['8.12.0', 'admitted'],
		['9.1.0', 'admitted'],
	] as const) {
		const server = startFakeRedisServer(version);

		try {
			const result = await assertRedisServerVersion(server.url, {
				warn: (message) => {
					throw new Error(message);
				},
			}).then(
				() => 'admitted',
				(error: unknown) => (String(error).includes('requires Redis 8.12') ? 'refused' : error),
			);

			expect(result, version).toBe(outcome);
			expect(server.commands, version).toContain('HELLO');
		} finally {
			server.stop();
		}
	}
});

test('the default client warns when nothing listens', async () => {
	const server = startFakeRedisServer('8.12.2');

	const url = server.url;

	server.stop();

	const warnings: string[] = [];

	await assertRedisServerVersion(url, { warn: (message) => warnings.push(message) });
	expect(warnings).toEqual([
		'Redis server version could not be checked at boot (ERR_REDIS_CONNECTION_CLOSED).',
	]);
});

test('reply versions parse only a dotted major and minor', () => {
	expect(redisReplyVersion({ version: '7.2.4' })).toEqual({ major: 7, minor: 2 });
	expect(redisReplyVersion({ version: '7.2' })).toEqual({ major: 7, minor: 2 });
	expect(redisReplyVersion({ version: '8.12.2' })).toEqual({ major: 8, minor: 12 });
	expect(redisReplyVersion({ version: '7.2x' })).toBeUndefined();
	expect(redisReplyVersion({ version: 'v7.2.4' })).toBeUndefined();
	expect(redisReplyVersion(undefined)).toBeUndefined();
});

test('Redis boot rejects a typed credential failure without exposing driver text', async () => {
	const error = Object.assign(new Error('private credential data'), {
		code: 'ERR_REDIS_AUTHENTICATION_FAILED',
	});

	const warnings: string[] = [];

	let closed = false;

	await expect(
		assertRedisServerVersion('redis://configured.invalid', {
			connect: () => ({
				send: async () => {
					throw error;
				},
				close: () => {
					closed = true;
				},
			}),
			warn: (message) => warnings.push(message),
		}),
	).rejects.toThrow('ERR_REDIS_AUTHENTICATION_FAILED');
	expect(warnings).toEqual([]);
	expect(closed).toBe(true);
});
