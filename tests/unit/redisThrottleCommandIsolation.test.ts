import { expect, test } from 'bun:test';

import { createRedisThrottleConsumer } from '@getstrata/core/http/redisThrottleStore';

class SyntheticRedis {
	readonly pending = new Map<string, PromiseWithResolvers<number>>();
	closed = 0;
	send(_command: string, args: string[]) {
		const key = args[2] ?? '';

		if (key === 'reject') {
			return Promise.reject(new Error('synthetic per-command failure'));
		}

		if (key === 'malformed') {
			return Promise.resolve('not-a-counter');
		}

		if (key === 'throw') {
			throw new Error('synthetic synchronous command failure');
		}

		const pending = Promise.withResolvers<number>();

		this.pending.set(key, pending);

		return pending.promise;
	}
	close() {
		this.closed++;
		for (const entry of this.pending.values()) {
			entry.reject(new Error('connection closed'));
		}

		this.pending.clear();
	}
}

for (const mode of ['reject', 'malformed', 'timeout', 'throw']) {
	test(`Redis throttle isolates ${mode} from concurrent requests`, async () => {
		const clients: SyntheticRedis[] = [];

		const consume = createRedisThrottleConsumer(
			{ redisUrl: 'synthetic://fixture', commandTimeoutMs: 200 },
			() => {
				const client = new SyntheticRedis();

				clients.push(client);

				return client;
			},
		);

		try {
			const failure = consume(mode, 60).catch((error: unknown) => error);

			if (mode === 'timeout') {
				await Bun.sleep(50);
			}

			const healthy = consume('healthy', 60).catch((error: unknown) => error);

			await Promise.resolve();
			const first = clients[0];

			expect(clients).toHaveLength(1);
			expect(await failure).toBeInstanceOf(Error);
			expect(first?.closed).toBe(0);
			const next = consume('next', 60);

			await Promise.resolve();
			expect(clients).toHaveLength(2);
			clients[1]?.pending.get('next')?.resolve(1);
			expect(await next).toBe(1);
			first?.pending.get('healthy')?.resolve(1);
			expect(await healthy).toBe(1);
			expect(first?.closed).toBe(1);
		} finally {
			consume.dispose();
			consume.dispose();
		}
		expect(clients[1]?.closed).toBe(1);
	});
}
