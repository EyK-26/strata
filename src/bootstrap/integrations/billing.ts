/**
 * Stripe subscription sync, on with `billing` in `defineApplication`: the signed webhook route, the
 * subscription it keeps and the route that reads it.
 */
import type { BusinessRouteHandler } from '@getstrata/bootstrap/persistenceContracts';
import { BadRequestError } from '@getstrata/core/errors/http';
import { jsonResponse } from '@getstrata/core/http/response';
import { verifyStripeWebhookSignature } from '@getstrata/core/security/stripeWebhook';

import type { AppRouteMap } from '../contracts';
import type { HttpKernel } from '../httpKernel';
import type { BusinessRequestPorts, VerifiedTenantResolver } from '../persistenceContracts';
import type { HttpRouteContract } from '../routeContract';

export interface StripeWebhookEvent {
	readonly id: string;
	readonly type: string;
	readonly created: number;
	readonly data: { readonly object: Record<string, unknown> };
}

export interface BillingOptions {
	/**
	 * Runs for each new subscription event after the framework has stored the subscription, in
	 * the same transaction and workspace: map Stripe prices to your plans here.
	 */
	readonly onEvent?: (event: StripeWebhookEvent, ports: BusinessRequestPorts) => Promise<void>;
}

const SUBSCRIPTION_EVENTS = [
	'customer.subscription.created',
	'customer.subscription.updated',
	'customer.subscription.deleted',
];

const SUBSCRIPTION_STATUSES = [
	'incomplete',
	'incomplete_expired',
	'trialing',
	'active',
	'past_due',
	'canceled',
	'unpaid',
	'paused',
];

/** The largest second count `TIMESTAMPTZ` and `Date` both hold. */
const MAX_UNIX_SECONDS = 253402300799;

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function unixSeconds(value: unknown): value is number {
	return (
		typeof value === 'number' &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		value <= MAX_UNIX_SECONDS
	);
}

function stripeId(value: unknown, pattern: RegExp): value is string {
	return typeof value === 'string' && value.length <= 255 && pattern.test(value);
}

function parseBody(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		throw new BadRequestError('Invalid Stripe JSON.');
	}
}

export function readStripeEvent(body: string): StripeWebhookEvent {
	const value: unknown = parseBody(body);

	if (
		!record(value) ||
		!stripeId(value.id, /^evt_[A-Za-z0-9]+$/u) ||
		typeof value.type !== 'string' ||
		!value.type ||
		value.type.length > 255 ||
		!unixSeconds(value.created) ||
		!record(value.data) ||
		!record(value.data.object)
	) {
		throw new BadRequestError('Invalid Stripe event.');
	}

	return {
		id: value.id,
		type: value.type,
		created: value.created,
		data: { object: value.data.object },
	};
}

export function readStripeSubscription(event: StripeWebhookEvent) {
	if (!SUBSCRIPTION_EVENTS.includes(event.type)) {
		return null;
	}

	const { id, customer, status, current_period_end: periodEnd } = event.data.object;

	if (
		!stripeId(id, /^sub_[A-Za-z0-9]+$/u) ||
		!stripeId(customer, /^cus_[A-Za-z0-9]+$/u) ||
		typeof status !== 'string' ||
		!SUBSCRIPTION_STATUSES.includes(status)
	) {
		throw new BadRequestError('Invalid Stripe subscription.');
	}

	return {
		id,
		customer,
		status: event.type === 'customer.subscription.deleted' ? 'canceled' : status,
		eventTime: new Date(event.created * 1000),
		periodEnd: unixSeconds(periodEnd) ? new Date(periodEnd * 1000) : null,
	};
}

/** Out-of-order deliveries never overwrite newer state, and a canceled subscription stays so. */
async function storeSubscription(
	event: StripeWebhookEvent,
	{ database, established }: BusinessRequestPorts,
	rls: boolean,
): Promise<void> {
	const subscription = readStripeSubscription(event);

	if (!subscription) {
		return;
	}

	const { id, status, eventTime, periodEnd } = subscription;

	const values = [id, status, eventTime, periodEnd];

	await database.execute({
		text: `INSERT INTO subscription (stripe_subscription_id, status, stripe_event_time, current_period_end${rls ? ', tenant_id' : ''})
			VALUES ($1, $2, $3, $4${rls ? ', $5' : ''}) ON CONFLICT (stripe_subscription_id) DO UPDATE
			SET status = EXCLUDED.status, stripe_event_time = EXCLUDED.stripe_event_time,
				current_period_end = EXCLUDED.current_period_end, updated_at = NOW()
			WHERE subscription.status <> 'canceled' AND (
				subscription.stripe_event_time < EXCLUDED.stripe_event_time OR
				(subscription.stripe_event_time = EXCLUDED.stripe_event_time AND EXCLUDED.status = 'canceled')
			)`,
		params: rls ? [...values, established.tenant.id] : values,
	});
}

const webhookDocument: HttpRouteContract = {
	summary: 'Receive a Stripe billing event',
	parameters: [
		{ name: 'Stripe-Signature', in: 'header', required: true, schema: { type: 'string' } },
	],
	requestBody: {
		required: true,
		content: {
			'application/json': {
				'x-strata-raw-body': true,
				schema: {
					type: 'object',
					required: ['id', 'type', 'created', 'data'],
					properties: {
						id: { type: 'string', pattern: '^evt_[A-Za-z0-9]+$', maxLength: 255 },
						type: { type: 'string', minLength: 1, maxLength: 255 },
						created: { type: 'integer', minimum: 0, maximum: MAX_UNIX_SECONDS },
						data: {
							type: 'object',
							properties: { object: { type: 'object' } },
							required: ['object'],
						},
					},
				},
			},
		},
	},
	responses: {
		200: {
			description: 'Event accepted, ignored, or already processed',
			content: {
				'application/json': {
					schema: {
						type: 'object',
						required: ['received'],
						properties: {
							received: { const: true },
							ignored: { type: 'boolean' },
							duplicate: { type: 'boolean' },
							id: { type: 'string' },
							type: { type: 'string' },
						},
					},
				},
			},
		},
		400: { description: 'Invalid Stripe event' },
		401: { description: 'Missing or invalid Stripe signature' },
		503: { description: 'Stripe webhook unavailable' },
	},
};

export function billingRoutes(
	kernel: HttpKernel,
	{ rls, secret, onEvent }: BillingOptions & { readonly rls: boolean; readonly secret: string },
): AppRouteMap {
	/** The workspace is the one linked to the customer of a correctly signed event. */
	const verifiedTenant: VerifiedTenantResolver = async (request, ports) => {
		if (!secret) {
			return jsonResponse({ error: 'STRIPE_WEBHOOK_SECRET is not set.' }, { status: 503 });
		}

		const body = await request.clone().text();

		verifyStripeWebhookSignature(body, request.headers.get('stripe-signature'), secret);

		const subscription = readStripeSubscription(readStripeEvent(body));

		if (!subscription) {
			return jsonResponse({ received: true, ignored: true });
		}

		if (!rls) {
			return 1;
		}

		const [workspace] = await ports.policy.run(
			ports.database,
			{ kind: 'identifier', identifier: subscription.customer },
			(database) =>
				database.execute<{ tenant_id: number }>({
					text: 'SELECT tenant_id FROM stripe_customer_workspace WHERE stripe_customer_id = $1',
					params: [subscription.customer],
				}),
		);

		return (
			workspace?.tenant_id ??
			jsonResponse({ error: 'Stripe customer is not linked to a workspace.' }, { status: 409 })
		);
	};

	const controller: Record<'stripeWebhook' | 'subscription', BusinessRouteHandler> = {
		stripeWebhook: async (request, ports) => {
			const event = readStripeEvent(await request.text());

			const applied = await ports.database.transaction(async (database) => {
				const recorded = await database.execute<{ recorded: number }>({
					text: `INSERT INTO stripe_webhook_event (id, event_type${rls ? ', tenant_id' : ''}) VALUES ($1, $2${rls ? ', $3' : ''}) ON CONFLICT DO NOTHING RETURNING 1 AS recorded`,
					params: rls
						? [event.id, event.type, ports.established.tenant.id]
						: [event.id, event.type],
				});

				if (recorded.length === 0) {
					return false;
				}

				await storeSubscription(event, { ...ports, database }, rls);
				await onEvent?.(event, { ...ports, database });

				return true;
			});

			return jsonResponse({ received: true, duplicate: !applied, id: event.id, type: event.type });
		},
		subscription: async (_request, ports) => {
			const [row] = await ports.database.execute<Record<string, unknown>>({
				text: `SELECT plan, status, stripe_subscription_id, current_period_end FROM subscription${rls ? ' WHERE tenant_id = $1' : ''} ORDER BY (status = 'canceled'), stripe_event_time DESC, id DESC LIMIT 1`,
				params: rls ? [ports.established.tenant.id] : [],
			});

			return jsonResponse(row ?? { plan: 'free', status: 'none' });
		},
	};

	return {
		'/billing/webhooks/stripe': {
			POST: kernel.route(controller.stripeWebhook, {
				verifiedTenant,
				csrf: 'exempt',
				openApi: webhookDocument,
			}),
		},
		'/api/v1/billing/subscription': {
			GET: kernel.route(controller.subscription, {
				auth: 'required',
				tokenAbility: 'billing:read',
				openApi: {
					summary: 'Read the billing subscription',
					responses: {
						200: {
							description: 'Current subscription or free plan',
							content: { 'application/json': { schema: { type: 'object' } } },
						},
					},
				},
			}),
		},
	};
}
