import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import type { AuthUser } from '@getstrata/core/auth/authContext';
import { AuthManager, GuestGuard } from '@getstrata/core/auth/guard';
import { Policy, PolicyDeniedError, PolicyGate } from '@getstrata/core/auth/policy';
import {
	NotFoundError,
	PreconditionFailedError,
	ValidationError,
} from '@getstrata/core/errors/http';
import { conditionalJsonResponse } from '@getstrata/core/http/conditionalResponse';
import { etagFromResource } from '@getstrata/core/http/etag';
import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';
import {
	type RouteModelBindingPorts,
	securedBindRouteModel,
} from '@getstrata/core/http/securedRouteModelBinding';

import {
	enableDevAuthHeaders,
	guestGuardOptions,
	restoreDevAuthHeaders,
} from '../helpers/devAuthHeaders';

interface WidgetRecord {
	id: number;
	name: string;
	updated_at: string;
}

class WidgetPolicy extends Policy {
	override view(_user: AuthUser | null, _resource: WidgetRecord): boolean {
		return true;
	}

	override update(_user: AuthUser | null, _resource: WidgetRecord): boolean {
		return _user?.role === 'admin';
	}
}

type WidgetParams = { id: string };

function bootstrapPolicyGate(): RouteModelBindingPorts {
	const auth = new AuthManager(new GuestGuard(guestGuardOptions()));

	const gate = new PolicyGate();

	gate.register('widget', new WidgetPolicy());

	return { auth, authorize: gate.authorizeRecord.bind(gate), etagEnabled: true };
}

describe('securedBindRouteModel', () => {
	let previousHeaders: string | undefined;

	beforeEach(() => {
		previousHeaders = enableDevAuthHeaders();
	});
	afterEach(() => {
		restoreDevAuthHeaders(previousHeaders);
	});
	test('authorizes against the resolved model before running the handler', async () => {
		const ports = bootstrapPolicyGate();

		const handler = securedBindRouteModel(
			'id',
			async (id) => ({
				id,
				name: `Widget ${id}`,
				updated_at: '2026-01-01T00:00:00.000Z',
			}),
			{ resource: 'widget', action: 'update', conceal: false },
			async (_request, widget) => Response.json(widget),
			ports,
		);

		await expect(
			handler({
				params: { id: '1' },
				headers: new Headers(),
			} as Request & { params: WidgetParams }),
		).rejects.toThrow(PolicyDeniedError);

		const model = {
			id: 1,
			name: 'Widget 1',
			updated_at: '2026-01-01T00:00:00.000Z',
		};

		const etag = etagFromResource(model);

		const response = await handler({
			params: { id: '1' },
			headers: new Headers({
				'x-authenticated-user-id': '1',
				'x-authenticated-user-role': 'admin',
				'if-match': etag,
			}),
		} as Request & { params: WidgetParams });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(model);
	});

	test.each([undefined, true])(
		'concealment %s renders policy denial as a missing record',
		async (conceal) => {
			const handler = securedBindRouteModel(
				'id',
				async (id) => ({ id }),
				{ resource: 'widget', action: 'update', conceal },
				async () => new Response('unreachable'),
				bootstrapPolicyGate(),
			);

			await expect(
				handler({ params: { id: '1' }, headers: new Headers() } as Request & {
					params: WidgetParams;
				}),
			).rejects.toThrow(NotFoundError);
		},
	);

	test('propagates resolver failures before authorization runs', async () => {
		const ports = bootstrapPolicyGate();

		const handler = securedBindRouteModel(
			'id',
			async (id) => {
				throw new NotFoundError(`Widget ${id} not found.`);
			},
			{ resource: 'widget', action: 'update' },
			async () => Response.json({ ok: true }),
			ports,
		);

		await expect(
			handler({
				params: { id: '404' },
				headers: new Headers({
					'x-authenticated-user-id': '1',
					'x-authenticated-user-role': 'admin',
				}),
			} as Request & { params: WidgetParams }),
		).rejects.toThrow('Widget 404 not found.');
	});

	test('returns 304 for view when If-None-Match matches', async () => {
		const ports = bootstrapPolicyGate();

		const model = {
			id: 1,
			name: 'Widget 1',
			updated_at: '2026-01-01T00:00:00.000Z',
		};

		const etag = etagFromResource(model);

		const handler = securedBindRouteModel(
			'id',
			async () => model,
			{ resource: 'widget', action: 'view', etag: true },
			async (_request, widget) => Response.json(widget),
			ports,
		);

		const request = new Request('https://example.test/widgets/1', {
			headers: { 'if-none-match': etag },
		});

		const response = await handler(Object.assign(request, { params: { id: '1' } }));

		expect(response.status).toBe(304);
		expect(response.headers.get('etag')).toBe(etag);
	});

	test('rejects update when If-Match does not match', async () => {
		const ports = bootstrapPolicyGate();

		const handler = securedBindRouteModel(
			'id',
			async (id) => ({
				id,
				name: `Widget ${id}`,
				updated_at: '2026-01-01T00:00:00.000Z',
			}),
			{ resource: 'widget', action: 'update' },
			async (_request, widget) => Response.json(widget),
			ports,
		);

		await expect(
			handler({
				params: { id: '1' },
				headers: new Headers({
					'x-authenticated-user-id': '1',
					'x-authenticated-user-role': 'admin',
					'if-match': 'W/"stale"',
				}),
			} as Request & { params: WidgetParams }),
		).rejects.toThrow(PreconditionFailedError);
	});

	test.each([
		['demands', true],
		['does not demand', undefined],
	])('a write %s If-Match as the route declares', async (_case, requireIfMatch) => {
		const ports = bootstrapPolicyGate();

		const handler = securedBindRouteModel(
			'id',
			async (id) => ({
				id,
				name: `Widget ${id}`,
				updated_at: '2026-01-01T00:00:00.000Z',
			}),
			{ resource: 'widget', action: 'update', requireIfMatch },
			async (_request, widget) => Response.json(widget),
			ports,
		);

		const written = handler({
			method: 'PATCH',
			params: { id: '1' },
			headers: new Headers({
				'x-authenticated-user-id': '1',
				'x-authenticated-user-role': 'admin',
			}),
		} as Request & { params: WidgetParams });

		if (requireIfMatch) {
			await expect(written).rejects.toThrow(PreconditionFailedError);
		} else {
			expect((await written).status).toBe(200);
		}
	});
});

test('rejects invalid model ports and unchecked actions before resolving data', () => {
	const resolve = async (id: number) => ({ id });

	const handle = async () => new Response('unreachable');

	expect(() =>
		securedBindRouteModel(
			'id',
			resolve,
			{ resource: 'widget', action: 'view' },
			handle,
			{} as RouteModelBindingPorts,
		),
	).toThrow('Secured model binding requires explicit auth, authorization and ETag policy.');
	expect(() =>
		securedBindRouteModel(
			'id',
			resolve,
			{ resource: 'widget', action: 'publish' } as never,
			handle,
			bootstrapPolicyGate(),
		),
	).toThrow('Custom model authorization actions must come from recordPolicy().');
});

test('model bindings conceal malformed numeric IDs on browser routes and report validation on API routes', async () => {
	const resolve = mock(async (id: number) => ({ id }));

	const handle = mock(async () => new Response('unreachable'));

	const bound = securedBindRouteModel(
		'id',
		resolve,
		{ resource: 'widget', action: 'view' },
		handle,
		bootstrapPolicyGate(),
	);

	const request = Object.assign(new Request('https://example.test/widgets/invalid'), {
		params: { id: 'invalid' },
	});

	await expect(
		runWithRequestMeta({ ipAddress: null, userAgent: null, errorFormat: 'web' }, () =>
			bound(request),
		),
	).rejects.toBeInstanceOf(NotFoundError);
	await expect(bound(request)).rejects.toBeInstanceOf(ValidationError);
	expect(resolve).not.toHaveBeenCalled();
	expect(handle).not.toHaveBeenCalled();
});

test('an explicit ETag opt-out serves matching conditional requests without a validator', async () => {
	const model = { id: 1, name: 'Widget', updated_at: '2026-02-01T00:00:00.000Z' };

	const bound = securedBindRouteModel(
		'id',
		async () => model,
		{ resource: 'widget', action: 'view', etag: false },
		(_request, item) => Response.json(item),
		bootstrapPolicyGate(),
	);

	const request = Object.assign(
		new Request('https://example.test/widgets/1', {
			headers: { 'if-none-match': etagFromResource(model) },
		}),
		{ params: { id: '1' } },
	);

	const response = await bound(request);

	expect(response.status).toBe(200);
	expect(response.headers.has('etag')).toBeFalse();
	expect(await response.json()).toEqual(model);
});

test('relationships and appended data use the complete application representation', async () => {
	const order = { id: 15, status: 'pending', updated_at: '2026-02-01' };

	let quantity = 2;

	const representation = () => ({ ...order, lines: [{ id: 100, quantity }], units: quantity });

	const ports = { ...bootstrapPolicyGate(), authorize: async () => {} };

	const authorization = { resource: 'order', action: 'view' } as const;

	const send = (headers: Record<string, string> = {}) =>
		Object.assign(new Request('https://example.test/orders/15', { headers }), {
			params: { id: '15' },
		});

	const untagged = securedBindRouteModel(
		'id',
		async () => order,
		authorization,
		() => Response.json(representation()),
		ports,
	);

	const response = await untagged(send({ 'if-none-match': etagFromResource(order) }));

	expect(response.status).toBe(200);
	expect(response.headers.has('etag')).toBe(false);

	const bodyTag = securedBindRouteModel(
		'id',
		async () => order,
		authorization,
		(request) => conditionalJsonResponse(request, representation(), { etagEnabled: true }),
		ports,
	);

	const initial = await bodyTag(send());

	const tag = initial.headers.get('etag');

	expect(tag).toBeTruthy();
	expect((await bodyTag(send({ 'if-none-match': tag ?? '' }))).status).toBe(304);
	quantity++;
	const changed = await bodyTag(send({ 'if-none-match': tag ?? '' }));

	expect(changed.status).toBe(200);
	expect(changed.headers.get('etag')).not.toBe(tag);
	expect(await changed.json()).toMatchObject({ lines: [{ id: 100, quantity: 3 }], units: 3 });
});
