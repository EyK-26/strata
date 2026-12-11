import { describe, expect, test } from 'bun:test';

import type { PersistenceInvocation, SelectedSession } from '@getstrata/core/contracts/persistence';

import { createPrivilegedTenantResolver } from '../../src/bootstrap/tenantResolution';

const transaction = { name: 'tx' } as unknown as SelectedSession;

function fixture() {
	const calls: { envelope: unknown; via: string; mode?: unknown }[] = [];

	const invoke = (async (envelope, work) =>
		work({
			database: {
				transaction: (callback: (selected: SelectedSession) => unknown) => {
					calls.push({ envelope, via: 'transaction' });

					return callback(transaction);
				},
			},
			policy: {
				run: (
					_database: unknown,
					mode: unknown,
					callback: (selected: SelectedSession) => unknown,
				) => {
					calls.push({ envelope, via: 'policy', mode });

					return callback(transaction);
				},
			},
		} as never)) as PersistenceInvocation;

	const seen: { selected: SelectedSession; id: number }[] = [];

	const resolve = async (selected: SelectedSession, id: number) => {
		seen.push({ selected, id });

		return id === 4 ? { id, slug: 'four' } : null;
	};

	return { calls, invoke, resolve, seen };
}

const envelope = { kind: 'command', actor: { kind: 'system', policy: 'tenant.resolve' } };

describe('createPrivilegedTenantResolver', () => {
	test('under RLS it reads the tenant through a bypass scope', async () => {
		const { calls, invoke, resolve, seen } = fixture();

		const lookup = createPrivilegedTenantResolver(invoke, 'rls', resolve);

		expect(await lookup(4)).toEqual({ id: 4, slug: 'four' });
		expect(await lookup(5)).toBeNull();
		expect(calls).toEqual([
			{ envelope, via: 'policy', mode: { kind: 'bypass' } },
			{ envelope, via: 'policy', mode: { kind: 'bypass' } },
		]);
		expect(seen).toEqual([
			{ selected: transaction, id: 4 },
			{ selected: transaction, id: 5 },
		]);
	});

	test('without RLS it reads the tenant in a plain transaction', async () => {
		const { calls, invoke, resolve } = fixture();

		for (const tenancy of ['column', 'none', undefined]) {
			expect(await createPrivilegedTenantResolver(invoke, tenancy, resolve)(4)).toEqual({
				id: 4,
				slug: 'four',
			});
		}

		expect(calls.map((call) => call.via)).toEqual(['transaction', 'transaction', 'transaction']);
	});
});
