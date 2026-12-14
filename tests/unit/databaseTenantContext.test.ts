import { describe, expect, test } from 'bun:test';

import {
	runWithMigrationBypassForIdentifier,
	runWithScopedTenantTransaction,
} from '@getstrata/core/tenant/databaseTenantContext';

import type { SqlFixture } from '../helpers/boundRepositoryHarness';
import { withPolicyPersistence } from '../helpers/policyPersistence';

function sqlFixture(
	calls: Array<{ text: string; params: readonly unknown[] }>,
	previous = { tenant_id: '7', bypass_identifier: 'old' },
): SqlFixture {
	return {
		async unsafe<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
			calls.push({ text, params });

			return (text.includes('current_setting') ? [previous] : []) as T[];
		},
	};
}

describe('explicit PostgreSQL policy helpers', () => {
	test('root identifier scope sets a transaction-local identifier without reading or restoring prior settings', async () => {
		const calls: Array<{ text: string; params: readonly unknown[] }> = [];

		await withPolicyPersistence(sqlFixture(calls), async ({ database, policy }) => {
			expect(
				await runWithMigrationBypassForIdentifier(
					database,
					policy,
					' user@example.test ',
					async (child) => {
						expect(child).not.toBe(database);
						await child.execute({ text: 'SELECT 1', params: [] });

						return 'ok';
					},
				),
			).toBe('ok');
		});
		expect(calls[0]).toEqual({
			text: "SELECT set_config('app.bypass_identifier', $1, true), set_config('app.tenant_id', '', true)",
			params: ['user@example.test'],
		});
		expect(calls[1]?.text).toBe('SELECT 1');
		expect(calls).toHaveLength(2);
	});
	test('nested identifier scope uses the selected child and restores the outer domain', async () => {
		const calls: Array<{ text: string; params: readonly unknown[] }> = [];

		await withPolicyPersistence(sqlFixture(calls), ({ database, policy }) =>
			database.transaction(async (outer) => {
				const result = await runWithMigrationBypassForIdentifier(
					outer,
					policy,
					'  user@example.test  ',
					async (child) => {
						expect(child).not.toBe(outer);
						await child.execute({ text: 'SELECT child_work', params: [] });

						return 'nested';
					},
				);

				expect(result).toBe('nested');
				await outer.execute({ text: 'SELECT outer_work', params: [] });
			}),
		);
		expect(calls[1]).toEqual({
			text: "SELECT set_config('app.bypass_identifier', $1, true), set_config('app.tenant_id', '', true)",
			params: ['user@example.test'],
		});
		expect(calls.filter((call) => call.params.includes('true'))).toEqual([]);
		expect(calls.at(-2)?.params).toEqual(['7', 'old']);
		expect(calls.at(-1)?.text).toBe('SELECT outer_work');
	});
	test('empty and non-positive identifiers fail before any database effect', async () => {
		const calls: Array<{ text: string; params: readonly unknown[] }> = [];

		await withPolicyPersistence(sqlFixture(calls), async ({ database, policy }) => {
			for (const id of ['', '   ', 0, -3, Number.NaN, 1.5]) {
				await expect(
					runWithMigrationBypassForIdentifier(database, policy, id, async () => 'nope'),
				).rejects.toThrow(/caller-supplied identifier/);
			}

			expect(calls).toEqual([]);
			expect(await runWithMigrationBypassForIdentifier(database, policy, 1, async () => 'ok')).toBe(
				'ok',
			);
			expect(calls[0]?.params).toEqual(['1']);
		});
	});
	test('callback failure remains a rollback failure instead of a successful restoration', async () => {
		const calls: Array<{ text: string; params: readonly unknown[] }> = [];

		await withPolicyPersistence(sqlFixture(calls), async ({ database, policy }) => {
			await expect(
				runWithMigrationBypassForIdentifier(database, policy, 'user@example.test', async () => {
					throw new Error('operation failed');
				}),
			).rejects.toThrow('operation failed');
		});
		expect(calls).toHaveLength(1);
	});
	test('retired unbounded policies reject JavaScript callers before SQL or callback admission', async () => {
		const calls: Array<{ text: string; params: readonly unknown[] }> = [];

		await withPolicyPersistence(sqlFixture(calls), async ({ database, policy }) => {
			let callbacks = 0;

			await expect(
				policy.run(database, { kind: 'bypass' } as never, () => {
					callbacks++;
				}),
			).rejects.toThrow('Invalid established database policy.');
			expect(callbacks).toBe(0);
			expect(calls).toEqual([]);
		});
	});
	test('a missing policy rejects the returned promise instead of throwing', async () => {
		await withPolicyPersistence(sqlFixture([]), async ({ database }) => {
			const none = undefined as never;

			const pending = [
				runWithScopedTenantTransaction(
					database,
					none,
					{ kind: 'identifier', identifier: 1 },
					() => 1,
				),
				runWithMigrationBypassForIdentifier(database, none, 'user@example.test', () => 1),
			];

			for (const promise of pending) {
				await expect(promise).rejects.toThrow(TypeError);
			}
		});
	});
});
