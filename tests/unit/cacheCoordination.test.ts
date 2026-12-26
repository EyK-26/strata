import { expect, test } from 'bun:test';

import { SimpleCache } from '#core/cache/simpleCache';

import { withCacheLock } from '../../src/core/cache/lock';

test('a late acquisition never invokes the callback and stale releases cannot succeed', async () => {
	for (const failure of ['renew', 'release']) {
		let calls = 0;

		const tokenSet = new Set<string>();

		const attempt = withCacheLock(
			async (action, key, token) => {
				expect(key).toBe('item');
				tokenSet.add(token);

				return action !== failure;
			},
			'item',
			1000,
			async () => {
				calls++;
			},
		);

		await expect(attempt).rejects.toThrow('ownership lost');
		expect(tokenSet.size).toBe(1);
		expect(calls).toBe(Number(failure === 'release'));
	}

	const cache = new SimpleCache();

	await expect(cache.lock('X'.repeat(4097), 5000, async () => {})).rejects.toThrow();
});

test('a concurrent release failure retains the original work error and both causes', async () => {
	const work = Error('work');

	const release = Error('release');

	const result = withCacheLock(
		async (action) => {
			if (action === 'release') {
				throw release;
			}

			return true;
		},
		'cache',
		2000,
		async () => {
			throw work;
		},
	);

	await expect(result).rejects.toMatchObject({ cause: work, errors: [work, release] });
});
