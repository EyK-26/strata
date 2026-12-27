import { describe, expect, test } from 'bun:test';

import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';

describe('CacheRepository', () => {
	test('remember stores and returns cached values', async () => {
		const repository = new CacheRepository(new SimpleCache(1_000, 10));

		let calls = 0;

		const first = await repository.remember('users:1', async () => {
			calls += 1;

			return { id: 1 };
		});

		const second = await repository.remember('users:1', async () => {
			calls += 1;

			return { id: 2 };
		});

		expect(first).toEqual({ id: 1 });
		expect(second).toEqual({ id: 1 });
		expect(calls).toBe(1);
	});

	test('forget removes a single cache entry', async () => {
		const repository = new CacheRepository(new SimpleCache(1_000, 10));

		await repository.remember('users:1', async () => 1);
		expect(await repository.forget('users:1')).toBe(true);
		expect(await repository.get<number>('users:1')).toBeUndefined();
	});

	test('tags flush only entries in the selected tag groups', async () => {
		const repository = new CacheRepository(new SimpleCache(1_000, 10));

		await repository
			.tags('organizations')
			.remember('organizations?page=1', async () => [{ id: 1 }]);
		await repository.tags('projects').remember('projects?page=1', async () => [{ id: 2 }]);
		await repository
			.tags('organizations', 'reports')
			.remember('reports/summary', async () => ({ total: 3 }));

		expect(await repository.tags('organizations').flush()).toBeUndefined();
		expect(await repository.get('organizations?page=1')).toBeUndefined();
		expect(await repository.get('reports/summary')).toBeUndefined();
		expect(await repository.get<Array<{ id: number }>>('projects?page=1')).toEqual([{ id: 2 }]);
	});

	test('invalidates by prefix and flushes everything', async () => {
		const repository = new CacheRepository(new SimpleCache(1_000, 10));

		await repository.put('widgets:prefix', 1);
		await repository.put('widgets:prefix?page=2', 2);
		await repository.put('widgets:remaining', 3);
		expect(await repository.invalidateByPrefix('widgets:prefix')).toBeUndefined();
		expect(await repository.get('widgets:prefix')).toBeUndefined();
		expect(await repository.get('widgets:prefix?page=2')).toBeUndefined();
		expect(await repository.get<number>('widgets:remaining')).toBe(3);

		await repository.flush();
		expect(await repository.get('widgets:remaining')).toBeUndefined();
	});
});
