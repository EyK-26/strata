import { expect, test } from 'bun:test';

import type { ExecutionEnvelope } from '@getstrata/core/contracts/application';
import type {
	ExecutionPersistence,
	PersistenceInvocation,
} from '@getstrata/core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { currentTenantId } from '@getstrata/core/tenant/tenantContext';

import { createHttpPersistence } from '../../../src/bootstrap/httpPersistence';

const database = {} as DatabaseSession;

const transaction = {} as TransactionSession;

test('verified integrations use their verified tenant and retain the tenant database policy', async () => {
	const envelopes: ExecutionEnvelope[] = [];

	const selected: number[] = [];

	const ports: ExecutionPersistence = {
		database,
		policy: {
			async run(_database, policy, work) {
				if (policy.kind !== 'tenant') {
					throw new Error('Unexpected non-tenant database policy.');
				}

				selected.push(policy.tenantId);

				return work(transaction);
			},
		},
	};

	const invoke: PersistenceInvocation = async (envelope, work) => {
		envelopes.push(envelope);

		return work(ports);
	};

	const handle = createHttpPersistence(invoke, {
		tenancy: 'rls',
		production: true,
		allowTenantDevHeaders: false,
		publicTenancy: {
			resolveTenantId: async () => {
				throw new Error('Host lookup is not part of this route.');
			},
		},
		metadata: () => ({
			async authenticate() {
				throw new Error('Session authentication is not part of this route.');
			},
			async memberships() {
				return [];
			},
			async userTenantId() {
				return 1;
			},
			async tenant(id) {
				return { id, slug: 'mapped-workspace' };
			},
		}),
	});

	const request = new Request('https://unrelated.example.test/billing/webhooks/stripe', {
		headers: { 'x-tenant-id': '1' },
	});

	const response = await handle(
		request,
		(_request, business) => {
			expect(business.database).toBe(transaction);
			expect(business.established.tenant.id).toBe(2);
			expect(currentTenantId()).toBe(2);

			return new Response('committed');
		},
		undefined,
		false,
		undefined,
		async () => 2,
	);

	expect(await response.text()).toBe('committed');
	expect(selected).toEqual([2]);
	expect(envelopes.at(-1)).toMatchObject({
		tenant: { id: 2 },
		actor: { kind: 'system', policy: 'http.verified-integration' },
	});

	const refused = await handle(
		request,
		() => {
			throw new Error('An unverified request has no business invocation.');
		},
		undefined,
		false,
		undefined,
		async () => new Response(null, { status: 401 }),
	);

	expect(refused.status).toBe(401);
	expect(selected).toEqual([2]);
});
