import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
	CORE_AUTH_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
} from '@getstrata/bootstrap/config';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel, readHttpRoutePolicy } from '@getstrata/bootstrap/httpKernel';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import {
	definePolicies,
	isCheckedRoutePolicy,
	Policy,
	PolicyGate,
	recordPolicy,
	routePolicy,
} from '@getstrata/core/auth/policy';
import { CacheRepository } from '@getstrata/core/cache/repository';
import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import { SimpleCacheStore } from '@getstrata/core/cache/simpleCacheStore';

import {
	enableDevAuthHeaders,
	guestGuardOptions,
	restoreDevAuthHeaders,
} from '../helpers/devAuthHeaders';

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
		createMockDependencies(
			container,
			new CacheRepository(new SimpleCacheStore(new SimpleCache(60_000, 20))),
		),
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
			const list = kernel.route(ok, { policy: { resource, action: 'viewAny' } });

			expect((await list(member())).status).toBe(403);
		}
	});

	test('a list route admits exactly what viewAny grants', async () => {
		const kernel = kernelWith({ notes: new ListingPolicy() });

		const list = kernel.route(ok, { policy: { resource: 'notes', action: 'viewAny' } });

		expect((await list(member())).status).toBe(200);
		expect(
			(
				await list(
					new Request('http://example.test/notes', {
						headers: { 'x-authenticated-user-id': '8', 'x-authenticated-user-role': 'viewer' },
					}),
				)
			).status,
		).toBe(403);
		expect(readHttpRoutePolicy(list)).toContain('policy:notes.viewAny');
	});

	test('an application action declared through routePolicy is checked on the route', async () => {
		const policies = definePolicies({ notes: new ListingPolicy() });

		const kernel = kernelWith(policies);

		const checked = routePolicy(policies, 'notes', 'exportAll');

		expect(Object.isFrozen(checked)).toBe(true);
		expect(isCheckedRoutePolicy(checked)).toBe(true);
		expect(isCheckedRoutePolicy({ resource: 'notes', action: 'viewAny' })).toBe(false);
		const route = kernel.route(ok, { policy: checked });

		expect((await route(member())).status).toBe(200);
		expect(readHttpRoutePolicy(route)).toContain('policy:notes.exportAll');
	});

	test('literal record actions are refused when the route is declared', () => {
		const kernel = kernelWith({ notes: new RecordGrantingPolicy() });

		for (const action of ['view', 'update', 'delete']) {
			expect(() => kernel.route(ok, { policy: { resource: 'notes', action } as never })).toThrow(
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

	test('routePolicy rejects unknown resources, unknown actions and non-actions', () => {
		const policies = definePolicies({ notes: new ListingPolicy() });

		const check = (resource: string, action: string) => () =>
			Reflect.apply(routePolicy, undefined, [policies, resource, action]);

		expect(check('missing', 'viewAny')).toThrow('Unknown policy resource "missing".');
		for (const action of ['archive', 'label', 'constructor', 'toString', '__proto__']) {
			expect(check('notes', action)).toThrow(`Unknown policy action "${action}" for "notes".`);
		}

		expect(() =>
			Reflect.apply(routePolicy, undefined, [{ notes: null }, 'notes', 'viewAny']),
		).toThrow('Unknown policy action "viewAny" for "notes".');
		expect(() =>
			Reflect.apply(routePolicy, undefined, [policies, 'notes', Symbol('viewAny')]),
		).toThrow('Unknown policy action "Symbol(viewAny)" for "notes".');
	});

	test('checked policies reject native actions declared for the wrong subject', () => {
		const policies = definePolicies({ notes: new RecordGrantingPolicy() });

		for (const action of ['view', 'update', 'delete']) {
			expect(() => Reflect.apply(routePolicy, undefined, [policies, 'notes', action])).toThrow(
				`Policy action "${action}" requires a record.`,
			);
		}

		for (const action of ['viewAny', 'create']) {
			expect(() => Reflect.apply(recordPolicy, undefined, [policies, 'notes', action])).toThrow(
				`Policy action "${action}" applies to a collection.`,
			);
		}
	});
});
