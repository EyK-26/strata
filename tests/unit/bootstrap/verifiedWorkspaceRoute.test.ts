import { expect, test } from 'bun:test';

import type { ExecutionEnvelope } from '#core/contracts/application';
import type { ExecutionPersistence, PersistenceInvocation } from '#core/contracts/persistence';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import { currentWorkspaceId } from '#core/workspace/workspaceContext';

import { createHttpPersistence } from '../../../src/bootstrap/httpPersistence';
import { openingRoute } from '../../helpers/openingRoute';
import { withPolicyPersistence } from '../../helpers/policyPersistence';
import { memberRoute } from '../../helpers/routeRules';

const database = {} as DatabaseSession;

const transaction = {} as TransactionSession;

test('verified integrations use their verified workspace and retain the workspace database policy', async () => {
	const envelopes: ExecutionEnvelope[] = [];

	const selected: number[] = [];

	const ports: ExecutionPersistence = {
		database,
		policy: {
			async run(_database, policy, work) {
				if (policy.kind !== 'workspace') {
					throw new Error('Unexpected non-workspace database policy.');
				}

				selected.push(policy.workspaceId);

				return work(transaction);
			},
		},
	};

	const invoke: PersistenceInvocation = async (envelope, work) => {
		envelopes.push(envelope);

		return work(ports);
	};

	const handle = createHttpPersistence(invoke, {
		workspaces: true,
		production: true,
		allowWorkspaceDevHeaders: false,
		workspaceSelection: {
			resolveWorkspaceId: async () => {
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
			workspaceAbilities: () => [],
			async workspace(id) {
				return { id, slug: 'mapped-workspace' };
			},
		}),
	});

	const request = new Request('https://unrelated.example.test/billing/webhooks/stripe', {
		headers: { 'x-workspace-id': '1' },
	});

	const response = await handle(
		request,
		openingRoute((_request, business) => {
			expect(business.database).toBe(transaction);
			expect(business.established.workspace.id).toBe(2);
			expect(currentWorkspaceId()).toBe(2);

			return new Response('committed');
		}),
		memberRoute,
		{ verifiedWorkspace: async () => 2 },
	);

	expect(await response.text()).toBe('committed');
	expect(selected).toEqual([2]);
	expect(envelopes.at(-1)).toMatchObject({
		workspace: { id: 2 },
		actor: { kind: 'system', policy: 'http.verified-integration' },
	});

	const refused = await handle(
		request,
		() => {
			throw new Error('An unverified request has no business invocation.');
		},
		memberRoute,
		{ verifiedWorkspace: async () => new Response(null, { status: 401 }) },
	);

	expect(refused.status).toBe(401);
	expect(selected).toEqual([2]);
});

test('verified integrations reject invalid or unavailable workspace identities before opening business persistence', async () => {
	const selected: number[] = [];

	const envelopes: ExecutionEnvelope[] = [];

	const invoke: PersistenceInvocation = (envelope, work) => {
		envelopes.push(envelope);

		return withPolicyPersistence({ unsafe: async () => [] }, work, { envelope });
	};

	const metadata = () => ({
		async authenticate(): Promise<never> {
			throw new Error('Verified integrations cannot authenticate request credentials.');
		},
		async memberships(): Promise<never> {
			throw new Error('Verified integrations have no account memberships.');
		},
		workspaceAbilities: () => [],
		async workspace(id: number) {
			selected.push(id);

			return id === 3 ? null : { id: 2, slug: 'mapped-workspace' };
		},
	});

	const configuration = {
		production: true,
		allowWorkspaceDevHeaders: false,
		metadata,
	};

	expect(() =>
		Reflect.apply(createHttpPersistence, undefined, [
			invoke,
			{ ...configuration, workspaces: 'schema' },
		]),
	).toThrow('HTTP workspaces must be true or false.');
	expect(envelopes).toEqual([]);

	const workspace = createHttpPersistence(invoke, { ...configuration, workspaces: true });

	const standalone = createHttpPersistence(invoke, { ...configuration, workspaces: false });

	const request = new Request('https://integration.example.test/webhooks/provider');

	const handler = () => {
		throw new Error('An unavailable identity cannot enter the business handler.');
	};

	for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		await expect(
			workspace(request, handler, memberRoute, { verifiedWorkspace: async () => id }),
		).rejects.toThrow('Verified workspace route must resolve a positive workspace id.');
	}

	expect(selected).toEqual([]);
	await expect(
		workspace(request, handler, memberRoute, { verifiedWorkspace: async () => 3 }),
	).rejects.toMatchObject({ status: 403, message: 'Verified workspace is unavailable.' });
	await expect(
		workspace(request, handler, memberRoute, { verifiedWorkspace: async () => 4 }),
	).rejects.toMatchObject({ status: 403, message: 'Verified workspace is unavailable.' });
	await expect(
		standalone(request, handler, memberRoute, { verifiedWorkspace: async () => 2 }),
	).rejects.toMatchObject({ status: 403, message: 'Verified workspace is unavailable.' });
	expect(selected).toEqual([3, 4]);
	expect(envelopes).toHaveLength(7);
	expect(envelopes.every((envelope) => envelope.metadata?.phase === 'metadata')).toBe(true);

	const admitted = await standalone(
		request,
		openingRoute((_request, { established }) => Response.json(established)),
		memberRoute,
		{ verifiedWorkspace: async () => 1 },
	);

	expect(admitted.status).toBe(200);
	expect(await admitted.json()).toEqual({
		auth: { user: null, credentialSource: null },
		memberships: [],
		workspace: { id: 1, slug: 'default' },
	});
	expect(selected).toEqual([3, 4]);
	expect(envelopes).toHaveLength(9);
	expect(envelopes.at(-1)).toMatchObject({
		metadata: { phase: 'verified-integration' },
		actor: { kind: 'system', policy: 'http.verified-integration' },
	});
});
