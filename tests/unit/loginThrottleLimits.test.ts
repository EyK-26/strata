import { describe, expect, test } from 'bun:test';

import {
	createLoginThrottleMiddleware,
	createMemoryLoginThrottleMiddleware,
} from '@getstrata/core/http/loginThrottleMiddleware';

function login(email: string): Request {
	return new Request('http://example.test/login', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email, password: 'secret' }),
	});
}

const next = async () => new Response('ok');

describe('memory login throttle', () => {
	test('rejects limits that are not non-negative safe integers', () => {
		for (const maxAttempts of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => createMemoryLoginThrottleMiddleware({ maxAttempts, decaySeconds: 60 })).toThrow(
				'Throttle maxAttempts must be a non-negative safe integer.',
			);
		}
	});

	test('an injected clock expires an existing login window without global reset state', async () => {
		let now = 0;

		const middleware = createMemoryLoginThrottleMiddleware({
			maxAttempts: 1,
			decaySeconds: 60,
			now: () => now,
		});

		try {
			expect((await middleware(login('a@example.test'), next)).status).toBe(200);
			expect((await middleware(login('a@example.test'), next)).status).toBe(429);

			now += 60_000;

			expect((await middleware(login('a@example.test'), next)).status).toBe(200);
			expect((await middleware(login('a@example.test'), next)).status).toBe(429);
		} finally {
			middleware.dispose();
		}
	});
});

describe('createLoginThrottleMiddleware', () => {
	test('a blank redis URL selects the in-memory throttle', async () => {
		const middleware = createLoginThrottleMiddleware({
			redisUrl: '   ',
			maxAttempts: 1,
			decaySeconds: 60,
			redisClient: {
				send: async () => {
					throw new Error('memory throttle must not use redis');
				},
			},
		});

		try {
			expect((await middleware(login('m@example.test'), next)).status).toBe(200);
			expect((await middleware(login('m@example.test'), next)).status).toBe(429);
		} finally {
			middleware.dispose();
		}
	});
});

describe('redis login throttle', () => {
	test('counts attempts in the store and fails closed when the store errors', async () => {
		let count = 0;

		const keys: string[] = [];

		const counting = createLoginThrottleMiddleware({
			redisUrl: ' redis://unused ',
			maxAttempts: 1,
			decaySeconds: 60,
			redisClient: {
				send: async (_command, args) => {
					keys.push(String(args[2]));

					return ++count;
				},
			},
		});

		const failing = createLoginThrottleMiddleware({
			redisUrl: 'redis://unused',
			maxAttempts: 1,
			decaySeconds: 60,
			redisClient: {
				send: async () => {
					throw new Error('redis down');
				},
			},
		});

		try {
			expect((await counting(login('A@example.test'), next)).status).toBe(200);
			expect((await counting(login('a@example.test'), next)).status).toBe(429);
			expect(keys[0]).toBe(keys[1]);
			expect(keys[0]).toContain('login-throttle');

			expect((await failing(login('a@example.test'), next)).status).toBe(503);
		} finally {
			counting.dispose();
			failing.dispose();
		}
	});
});
