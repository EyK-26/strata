import { describe, expect, test } from 'bun:test';

import type { MigrationDatabase } from '#core/database/migrations/types';

import { createScimSchemaMigration } from '../../../src/bootstrap/auth/accountSchema';
import {
	billingRoutes,
	readStripeEvent,
	readStripeSubscription,
} from '../../../src/bootstrap/integrations/billing';
import {
	createBillingSchemaMigration,
	createWebhooksSchemaMigration,
} from '../../../src/bootstrap/integrations/schema';
import { webhookListener } from '../../../src/bootstrap/integrations/webhookRoutes';

const event = (object: Record<string, unknown>, type = 'customer.subscription.updated') =>
	JSON.stringify({ id: 'evt_1', type, created: 100, data: { object } });

describe('Stripe events', () => {
	test('an event without a subscription touches no table', async () => {
		const handlers: ((request: Request, ports: never) => Promise<Response>)[] = [];

		const kernel = {
			route(handler: (typeof handlers)[number]) {
				handlers.push(handler);

				return handler;
			},
		};

		const statements: string[] = [];

		const database = {
			async execute({ text }: { text: string }) {
				statements.push(text);

				return [{ recorded: 1 }];
			},
			transaction: (work: (selected: unknown) => unknown) => work(database),
		};

		billingRoutes(kernel as never, {
			rls: false,
			secret: 'secret',
			billing: {} as never,
			warn: () => {},
		});

		const response = await handlers[0]?.(
			new Request('http://localhost', { method: 'POST', body: event({}, 'invoice.paid') }),
			{ database, established: {} } as never,
		);

		expect(await response?.json()).toEqual({ received: true, ignored: true });
		expect(statements).toEqual([]);
	});

	test('a body that is not a Stripe event is refused', () => {
		expect(() => readStripeEvent('{')).toThrow('Invalid Stripe JSON.');
		expect(() => readStripeEvent('[]')).toThrow('Invalid Stripe event.');
	});

	test('only subscription events carry a subscription, and a malformed one is refused', () => {
		expect(readStripeSubscription(readStripeEvent(event({}, 'invoice.paid')))).toBeNull();
		expect(() => readStripeSubscription(readStripeEvent(event({ id: 'sub_1' })))).toThrow(
			'Invalid Stripe subscription.',
		);
	});

	test.each([undefined, 'none', { data: 'none' }, { data: [null, {}, { price: { id: 7 } }] }])(
		'subscription items without a price are left out: %p',
		(items) => {
			const object = { id: 'sub_1', customer: 'cus_1', status: 'active', items };

			expect(readStripeSubscription(readStripeEvent(event(object)))?.items).toEqual([]);
		},
	);

	test('without a signing secret the route answers 503', async () => {
		let verifiedTenant: ((request: Request, ports: never) => Promise<unknown>) | undefined;

		const kernel = {
			route(_handler: unknown, options: { verifiedTenant?: typeof verifiedTenant }) {
				verifiedTenant ??= options.verifiedTenant;

				return () => new Response();
			},
		};

		billingRoutes(kernel as never, {
			rls: false,
			secret: '',
			billing: {} as never,
			warn: () => {},
		});

		const response = await verifiedTenant?.(new Request('http://localhost'), undefined as never);

		expect(response).toMatchObject({ status: 503 });
	});
});

test('the webhook listener requires an event name and dispatches with the outbox id', async () => {
	const dispatched: unknown[][] = [];

	const services = {
		resolve: () => ({
			dispatch: async (...input: unknown[]) => {
				dispatched.push(input.slice(2));
			},
		}),
	};

	const handle = (payload: unknown) =>
		webhookListener.handle({ id: 7, payload } as never, { database: {}, services } as never);

	await expect(handle({ data: 1 })).rejects.toThrow('Webhook publication requires an event name.');
	await handle({ event: 'order.created', data: { id: 1 } });
	await handle({ event: 'order.deleted' });
	expect(dispatched).toEqual([
		['order.created', { id: 1 }, { id: 7 }],
		['order.deleted', null, { id: 7 }],
	]);
});

describe('integration migrations roll back what they created', () => {
	async function rolledBack(migration: {
		down(db: MigrationDatabase, context?: { operation: 'fresh' }): Promise<void>;
	}): Promise<string> {
		const statements: string[] = [];

		await migration.down(
			{
				async unsafe<T>(query: string): Promise<T[]> {
					statements.push(query);

					return [];
				},
			},
			{ operation: 'fresh' },
		);

		return statements.join('\n');
	}

	test('billing, webhooks and SCIM', async () => {
		const billing = await rolledBack(createBillingSchemaMigration('billing', { rls: true }));

		for (const table of ['stripe_webhook_event', 'subscription', 'stripe_customer']) {
			expect(billing).toContain(table);
		}

		expect(await rolledBack(createBillingSchemaMigration('billing'))).toContain('stripe_customer');
		const webhooks = await rolledBack(createWebhooksSchemaMigration('webhooks'));

		expect(webhooks.indexOf('webhook_deliveries')).toBeGreaterThanOrEqual(0);

		expect(await rolledBack(createScimSchemaMigration('scim'))).toContain(
			'DROP TABLE auth_scim_profiles',
		);
	});
});
