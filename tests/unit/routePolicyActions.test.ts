import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
} from '#bootstrap/config';
import { AuthManager, GuestGuard } from '#core/auth/guard';
import { Policy, PolicyGate } from '#core/auth/policy';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { routeRecord } from '../../src/bootstrap/routeRecord';
import { ServiceContainer } from '../../src/core/contracts/container';
import {
	enableDevAuthHeaders,
	guestGuardOptions,
	restoreDevAuthHeaders,
} from '../helpers/devAuthHeaders';
import { enterTransport } from '../helpers/enterTransport';

import { createMockDependencies } from './testHelpers';

/** Grants every record decision, as a pre-viewAny policy that treated view as "list" did. */
class RecordGrantingPolicy extends Policy {
	override view(): boolean {
		return true;
	}

	override update(): boolean {
		return true;
	}

	override delete(): boolean {
		return true;
	}
}

class ListingPolicy extends Policy {
	static resource = 'notes';

	override viewAny(user: { role?: string } | null): boolean {
		return user?.role === 'member';
	}

	exportAll(user: { role?: string } | null): boolean {
		return user?.role === 'member';
	}

	approve(_user: unknown, _invoice: unknown): boolean {
		return true;
	}

	readonly label = 'not an action';
}

function kernelWith(policies: Record<string, Policy>) {
	const container = new ServiceContainer();

	container.set(CORE_AUTH_TOKEN, new AuthManager(new GuestGuard(guestGuardOptions())));
	const gate = new PolicyGate();

	for (const [resource, policy] of Object.entries(policies)) {
		gate.register(resource, policy);
	}

	container.set(CORE_POLICY_GATE_TOKEN, gate);
	container.set(CORE_POLICY_REGISTRY_TOKEN, gate);

	return createHttpKernel(
		createMockDependencies(container, new CacheRepository(new SimpleCache(60_000, 20))),
	);
}

const member = () =>
	new Request('http://example.test/notes', {
		headers: { 'x-authenticated-user-id': '7', 'x-authenticated-user-role': 'member' },
	});

const ok = async () => Response.json({ ok: true });

describe('route policies decide without a record', () => {
	let previousHeaders: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
	});
	afterEach(() => {
		restoreDevAuthHeaders(previousHeaders);
	});

	test('a list route fails closed for a policy without viewAny, even when view grants', async () => {
		const structural = { view: () => true, create: () => true };

		const kernel = kernelWith({
			granting: new RecordGrantingPolicy(),
			// Registered from untyped code: a policy object that predates viewAny.
			structural: structural as never,
		});

		for (const resource of ['granting', 'structural']) {
			const list = enterTransport(kernel.route(ok, { policy: { resource, action: 'viewAny' } }));

			expect((await list(member())).status).toBe(403);
		}
	});

	test('a list route admits exactly what viewAny grants', async () => {
		const kernel = kernelWith({ notes: new ListingPolicy() });

		const list = kernel.route(ok, { policy: { resource: 'notes', action: 'viewAny' } });

		expect((await enterTransport(list)(member())).status).toBe(200);
		expect(
			(
				await enterTransport(list)(
					new Request('http://example.test/notes', {
						headers: { 'x-authenticated-user-id': '8', 'x-authenticated-user-role': 'viewer' },
					}),
				)
			).status,
		).toBe(403);
		expect(routeRecord(list)?.policy).toEqual({ resource: 'notes', action: 'viewAny' });
	});

	test('an application action named on a route is checked there', async () => {
		const kernel = kernelWith({ notes: new ListingPolicy() });

		const route = kernel.route(ok, { policy: { resource: 'notes', action: 'exportAll' } });

		expect((await enterTransport(route)(member())).status).toBe(200);
		expect(routeRecord(route)?.policy).toEqual({ resource: 'notes', action: 'exportAll' });
	});

	test('literal record actions are refused when the route is declared', () => {
		const kernel = kernelWith({ notes: new RecordGrantingPolicy() });

		for (const action of ['view', 'update', 'delete']) {
			expect(() => kernel.route(ok, { policy: { resource: 'notes', action } })).toThrow(
				`Route policy action "${action}" needs a record`,
			);
		}
	});

	test('malformed route policies are refused when the route is declared', () => {
		const kernel = kernelWith({ notes: new ListingPolicy() });

		for (const policy of [
			{ resource: 'notes', action: 1 },
			{ resource: 'notes', action: '' },
			{ resource: '', action: 'viewAny' },
			{ resource: 1, action: 'viewAny' },
			{ action: 'viewAny' },
			'notes.viewAny',
		]) {
			expect(() => kernel.route(ok, { policy: policy as never })).toThrow('Invalid route policy.');
		}
	});
});
