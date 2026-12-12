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
	test('reads through the supplied invocation in plain transactions without bypass policy', async () => {
		const { calls, invoke, resolve, seen } = fixture();

		const lookup = createPrivilegedTenantResolver(invoke, resolve);

		expect(await lookup(4)).toEqual({ id: 4, slug: 'four' });
		expect(await lookup(5)).toBeNull();
		expect(calls).toEqual([
			{ envelope, via: 'transaction' },
			{ envelope, via: 'transaction' },
		]);
		expect(seen).toEqual([
			{ selected: transaction, id: 4 },
			{ selected: transaction, id: 5 },
		]);
	});

	test('propagates operations failures without retrying through another authority', async () => {
		const { calls, invoke, resolve } = fixture();

		const failure = new Error('operations unavailable');

		const unavailable: PersistenceInvocation = async () => {
			throw failure;
		};

		await expect(createPrivilegedTenantResolver(unavailable, resolve)(4)).rejects.toBe(failure);
		expect(calls).toEqual([]);
		expect(await createPrivilegedTenantResolver(invoke, resolve)(4)).toEqual({
			id: 4,
			slug: 'four',
		});
		expect(calls.map((call) => call.via)).toEqual(['transaction']);
	});
});
