import { describe, expect, test } from 'bun:test';

import { createSqlSamlAssertionReplayStore } from '#core/auth/saml/samlServiceProvider';
import { PersistenceError } from '#core/database/errors';

import { withPolicyPersistence } from '../helpers/policyPersistence';

function fakePool(calls: string[], uniqueOn = '') {
	const seen = new Set<string>();

	const pool = Object.assign(async () => [] as unknown[], {
		async begin<T>(callback: (tx: typeof pool) => Promise<T>) {
			return await callback(pool);
		},
		async close() {},
		async unsafe<T>(query: string, params?: readonly unknown[]) {
			calls.push(`${query} ${JSON.stringify(params ?? [])}`);
			const assertionId = String(params?.[0] ?? '');

			if (query.includes('INSERT INTO auth_saml_assertions') && seen.has(assertionId)) {
				throw Object.assign(new Error('duplicate'), {
					code: 'ERR_POSTGRES_SERVER_ERROR',
					errno: '23505',
				});
			}

			if (query.includes('INSERT INTO auth_saml_assertions')) {
				seen.add(assertionId);

				if (uniqueOn && assertionId === uniqueOn) {
					throw Object.assign(new Error('duplicate'), {
						code: 'ERR_POSTGRES_SERVER_ERROR',
						errno: '23505',
					});
				}
			}

			return [] as T[];
		},
	});

	return pool;
}

// SQL-shape fault fixture uses genuine canonical selection with explicitly synthetic native ACKs.
describe('selected SQL SAML replay store', () => {
	test('inserts consumed_at and garbage-collects stale rows after a live insert', async () => {
		const calls: string[] = [];

		await withPolicyPersistence(fakePool(calls), async ({ database }) => {
			const store = createSqlSamlAssertionReplayStore(database);

			await store.consume('assert-live');
			expect(calls[0]).toContain('INSERT INTO auth_saml_assertions');
			expect(calls[0]).toContain('consumed_at');
			expect(calls[1]).toContain('DELETE FROM auth_saml_assertions');
			expect(calls[1]).toContain('consumed_at <');
		});
	});

	test('treats a unique constraint as replay', async () => {
		const calls: string[] = [];

		await withPolicyPersistence(fakePool(calls, 'assert-dup'), async ({ database }) => {
			await expect(
				createSqlSamlAssertionReplayStore(database).consume('assert-dup'),
			).rejects.toThrow('replay');
			expect(calls.some((line) => line.includes('DELETE'))).toBe(false);
		});
	});
});

test('replay-store infrastructure failures retain their original error', async () => {
	const failure = new Error('replay database unavailable');

	const pool = fakePool([]);

	pool.unsafe = async () => {
		throw failure;
	};
	const error = await withPolicyPersistence(pool, async ({ database }) => {
		await createSqlSamlAssertionReplayStore(database).consume('must-not-authorize');
	}).then(
		() => {
			throw new Error('Expected infrastructure failure');
		},
		(error) => error,
	);

	expect(error).toBeInstanceOf(PersistenceError);
	expect(error.code).toBe('DATABASE_OPERATION_FAILED');
	expect(error.cause).toBe(failure);
});
