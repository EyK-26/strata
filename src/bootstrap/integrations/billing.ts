import { BadRequestError } from '#core/errors/http';
import { API_PREFIX } from '#core/http/apiPrefix';
import { jsonResponse, refusalResponse } from '#core/http/response';
import { verifyStripeWebhookSignature } from '#core/security/stripeWebhook';

import type { AppRouteMap } from '../contracts';
import type { HttpKernel } from '../httpKernel';
/**
 * Stripe subscription sync, on with `billing` in `defineApplication`: the signed webhook route, the
 * subscription it keeps and the route that reads it.
 */
import type {
	BusinessRequestPorts,
	BusinessRouteHandler,
	VerifiedWorkspaceResolver,
} from '../persistenceContracts';
import type { HttpRouteContract } from '../routeContract';

import {
	type BillingService,
	ENTITLED_STATUSES,
	STRIPE_CUSTOMER_ID,
	type SubscriptionStatus,
} from './billingService';

export interface StripeWebhookEvent {
	readonly id: string;
	readonly type: string;
	readonly created: number;
	readonly data: { readonly object: Record<string, unknown> };
}

export interface BillingOptions {
	/** Your Stripe price ids and the plan each one gives. */
	readonly plans?: Readonly<Record<string, string>>;
	/**
	 * Runs for each new subscription event after the framework has stored the subscription, in
	 * the same transaction and workspace: do the application's own work here.
	 */
	readonly onEvent?: (event: StripeWebhookEvent, ports: BusinessRequestPorts) => Promise<void>;
}

const SUBSCRIPTION_EVENTS = [
	'customer.subscription.created',
	'customer.subscription.updated',
	'customer.subscription.deleted',
];

const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = [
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

function knownStatus(value: unknown): value is SubscriptionStatus {
	return SUBSCRIPTION_STATUSES.some((status) => status === value);
}

/** The price and period of each item; Stripe API versions put the period on either level. */
function subscriptionItems(value: unknown) {
	const data: unknown = record(value) ? value.data : undefined;

	return (Array.isArray(data) ? data : []).flatMap((item: unknown) =>
		record(item) && record(item.price) && typeof item.price.id === 'string'
			? [{ price: item.price.id, periodEnd: item.current_period_end }]
			: [],
	);
}

export function readStripeSubscription(event: StripeWebhookEvent) {
	if (!SUBSCRIPTION_EVENTS.includes(event.type)) {
		return null;
	}

	const { id, customer, status, current_period_end: periodEnd, items } = event.data.object;

	if (
		!stripeId(id, /^sub_[A-Za-z0-9]+$/u) ||
		!stripeId(customer, STRIPE_CUSTOMER_ID) ||
		!knownStatus(status)
	) {
		throw new BadRequestError('Invalid Stripe subscription.');
	}

	return {
		id,
		customer,
		status: event.type === 'customer.subscription.deleted' ? 'canceled' : status,
		eventTime: new Date(event.created * 1000),
		periodEnd,
		items: subscriptionItems(items),
	};
}

/**
 * Out-of-order deliveries never overwrite newer state, and a canceled subscription stays so.
 * Returns the prices of a subscription that gives no plan because `plans` names none of them.
 */
async function storeSubscription(
	event: StripeWebhookEvent,
	subscription: NonNullable<ReturnType<typeof readStripeSubscription>>,
	{ database, established }: BusinessRequestPorts,
	workspaces: boolean,
	plans: ReadonlyMap<string, string>,
): Promise<string | undefined> {
	const { id, customer, status, eventTime, items } = subscription;

	// An add-on beside the plan's price leaves the plan alone.
	const item = items.find(({ price }) => plans.has(price)) ?? items[0];

	const entitled = ENTITLED_STATUSES.includes(status);

	const periodEnd = [subscription.periodEnd, item?.periodEnd].find(unixSeconds);

	const values = [
		id,
		customer,
		JSON.stringify(items.map(({ price }) => price)),
		status,
		eventTime,
		periodEnd === undefined ? null : new Date(periodEnd * 1000),
	];

	// Stripe's clock has seconds: in a tie, the states a subscription starts in never win.
	const first = event.type === 'customer.subscription.created';

	const inserted = await database.execute({
		text: `INSERT INTO subscription (stripe_subscription_id, stripe_customer_id, stripe_price_ids, status, stripe_event_time, current_period_end${workspaces ? ', workspace_id' : ''})
			VALUES ($1, $2, $3::text::jsonb, $4, $5, $6${workspaces ? ', $7' : ''})
			ON CONFLICT (stripe_subscription_id) DO NOTHING RETURNING 1 AS written`,
		params: workspaces ? [...values, established.workspace.id] : values,
	});

	// A separate update, because an upsert fails on a row that row-level security hides.
	const written =
		inserted.length > 0
			? inserted
			: await database.execute({
					text: `UPDATE subscription
						SET stripe_price_ids = $3::text::jsonb, status = $4, stripe_event_time = $5,
							current_period_end = $6, updated_at = NOW()
						WHERE stripe_subscription_id = $1 AND stripe_customer_id = $2 AND status <> 'canceled'
							AND (stripe_event_time < $5 OR
								(stripe_event_time = $5 AND ${first ? 'FALSE' : "$4 <> 'incomplete'"}))
						RETURNING 1 AS written`,
					params: values,
				});

	if (written.length > 0 && entitled && !(item && plans.has(item.price))) {
		return items.map(({ price }) => price).join(', ') || '(none)';
	}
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
		409: { description: 'Stripe customer is not linked' },
		503: { description: 'Stripe webhook unavailable' },
	},
};

const subscriptionDocument: HttpRouteContract = {
	summary: 'Read your billing subscription',
	responses: {
		200: {
			description: 'The subscription, or the free plan',
			content: {
				'application/json': {
					schema: {
						type: 'object',
						required: ['plan', 'status', 'periodEnd', 'stripeSubscriptionId'],
						properties: {
							plan: { type: 'string' },
							status: { type: 'string', enum: ['none', ...SUBSCRIPTION_STATUSES] },
							periodEnd: { type: ['string', 'null'], format: 'date-time' },
							stripeSubscriptionId: { type: ['string', 'null'] },
						},
					},
				},
			},
		},
	},
};

export function billingRoutes(
	kernel: HttpKernel,
	{
		workspaces,
		secret,
		plans = {},
		onEvent,
		billing,
		warn,
	}: BillingOptions & {
		readonly workspaces: boolean;
		readonly secret: string;
		readonly billing: BillingService;
		readonly warn: (message: string) => void;
	},
): AppRouteMap {
	// A map of the own keys, so a price such as `constructor` names no plan.
	const planByPrice: ReadonlyMap<string, string> = new Map(Object.entries(plans));

	/** The workspace is the one linked to the customer of a correctly signed event. */
	const verifiedWorkspace: VerifiedWorkspaceResolver = async (request, ports) => {
		if (!secret) {
			return refusalResponse(503, 'STRIPE_WEBHOOK_SECRET is not set.');
		}

		const body = await request.clone().text();

		verifyStripeWebhookSignature(body, request.headers.get('stripe-signature'), secret);

		const subscription = readStripeSubscription(readStripeEvent(body));

		if (!subscription) {
			return jsonResponse({ received: true, ignored: true });
		}

		const lookup = {
			text: `SELECT ${workspaces ? 'workspace_id' : '1 AS workspace_id'} FROM stripe_customer WHERE stripe_customer_id = $1`,
			params: [subscription.customer],
		};

		const [linked] = workspaces
			? await ports.policy.run(
					ports.database,
					{ kind: 'identifier', identifier: subscription.customer },
					(database) => database.execute<{ workspace_id: number }>(lookup),
				)
			: await ports.database.execute<{ workspace_id: number }>(lookup);

		return linked?.workspace_id ?? refusalResponse(409, 'Stripe customer is not linked.');
	};

	const controller: Record<'stripeWebhook' | 'subscription', BusinessRouteHandler> = {
		stripeWebhook: async (request, ports) => {
			const event = readStripeEvent(await request.text());

			const subscription = readStripeSubscription(event);

			// The workspace resolver answered every other event already.
			if (!subscription) {
				return jsonResponse({ received: true, ignored: true });
			}

			const { applied, unmapped } = await ports.database.transaction(async (database) => {
				const recorded = await database.execute<{ recorded: number }>({
					text: `INSERT INTO stripe_webhook_event (id, event_type, stripe_customer_id${workspaces ? ', workspace_id' : ''}) VALUES ($1, $2, $3${workspaces ? ', $4' : ''}) ON CONFLICT DO NOTHING RETURNING 1 AS recorded`,
					params: [
						event.id,
						event.type,
						subscription.customer,
						...(workspaces ? [ports.established.workspace.id] : []),
					],
				});

				if (recorded.length === 0) {
					return { applied: false, unmapped: undefined };
				}

				const unmapped = await storeSubscription(
					event,
					subscription,
					{ ...ports, database },
					workspaces,
					planByPrice,
				);

				await onEvent?.(event, { ...ports, database });

				return { applied: true, unmapped };
			});

			// Said once the event is stored: a rolled back delivery comes again.
			if (unmapped !== undefined) {
				warn(`No price in billing.plans among ${unmapped}: the subscription gives plan "free".`);
			}

			return jsonResponse({ received: true, duplicate: !applied, id: event.id, type: event.type });
		},
		subscription: async () => jsonResponse(await billing.subscription()),
	};

	return {
		'/billing/webhooks/stripe': {
			POST: kernel.route(controller.stripeWebhook, {
				verifiedWorkspace,
				csrf: 'exempt',
				openApi: webhookDocument,
			}),
		},
		[`${API_PREFIX}/billing/subscription`]: {
			GET: kernel.route(controller.subscription, {
				auth: 'required',
				tokenAbility: 'billing:read',
				openApi: subscriptionDocument,
			}),
		},
	};
}
