import { describe, expect, setSystemTime, test } from 'bun:test';

import { SimpleCache } from '#core/cache/simpleCache';

describe('SimpleCache', () => {
	test('refuses a size that holds no entry', () => {
		for (const maxEntries of [0, 1.5]) {
			expect(() => new SimpleCache(1_000, maxEntries)).toThrow(
				'maxEntries must be a positive integer.',
			);
		}
	});

	test('deduplicates inflight requests for the same key', async () => {
		const cache = new SimpleCache(1_000, 10);

		let loaderCalls = 0;

		const loader = async () => {
			loaderCalls += 1;
			await Bun.sleep(20);

			return { value: 42 };
		};

		const [first, second] = await Promise.all([
			cache.getOrSetTagged('answer', loader, []),
			cache.getOrSetTagged('answer', loader, []),
		]);

		expect(first).toEqual({ value: 42 });
		expect(second).toEqual({ value: 42 });
		expect(loaderCalls).toBe(1);
	});

	test('expires cached entries and can repopulate them', async () => {
		const cache = new SimpleCache(10, 10);

		await cache.set('temporary', 1);
		expect(await cache.get<number>('temporary')).toBe(1);

		await Bun.sleep(20);

		expect(await cache.get<number>('temporary')).toBeUndefined();

		const refreshedValue = await cache.getOrSetTagged('temporary', async () => 2, []);

		expect(refreshedValue).toBe(2);
		expect(await cache.get<number>('temporary')).toBe(2);
	});

	test('evicts the least recently used entry when max size is reached', async () => {
		const cache = new SimpleCache(1_000, 2);

		await cache.set('first', 1);
		await cache.set('second', 2);
		await cache.get('first');
		await cache.set('third', 3);

		expect(await cache.get<number>('first')).toBe(1);
		expect(await cache.get<number>('second')).toBeUndefined();
		expect(await cache.get<number>('third')).toBe(3);
	});

	test('a write and a remembered hit count as use', async () => {
		const cache = new SimpleCache(1_000, 3);

		await cache.set('rewritten', 1);
		await cache.set('remembered', 2);
		await cache.set('idle', 3);
		await cache.set('rewritten', 4);
		expect(await cache.getOrSetTagged('remembered', async () => 0, [])).toBe(2);
		await cache.set('new', 5);

		expect(await cache.get<number>('idle')).toBeUndefined();
		expect(await cache.get<number>('rewritten')).toBe(4);
		expect(await cache.get<number>('remembered')).toBe(2);
	});

	test('expired and evicted entries leave the tag index', async () => {
		const cache = new SimpleCache(1_000, 2);

		const indexed = () => [[...cache['indexedTags'].keys()], [...cache['tagIndex'].keys()]];

		for (let i = 0; i < 10; i++) {
			await cache.set(`report:${i}`, i, undefined, [`tag:${i}`]);
		}

		expect(indexed()).toEqual([
			['report:8', 'report:9'],
			['tag:8', 'tag:9'],
		]);

		try {
			setSystemTime(Date.now() + 2_000);
			expect(await cache.get('report:8')).toBeUndefined();
			expect(await cache.get('report:9')).toBeUndefined();
		} finally {
			setSystemTime();
		}

		expect(indexed()).toEqual([[], []]);
	});
});
