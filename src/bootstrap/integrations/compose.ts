import { LOGGER_TOKEN, QUEUE_TOKEN } from '#core/contracts/serviceTokens';
/**
 * What `billing` and `webhooks` in `defineApplication` add to an application: routes, the durable
 * listener, the delivery job and the runtime grants of their tables.
 */
import type { DurableListener } from '#core/events/outbox/index';

import { BILLING_TOKEN } from '../applicationTokens';
import { bootRefusal } from '../bootRefusal';
import type { AppDependencies } from '../contracts';
import type { JobManifestEntry } from '../discovery';
import type { HttpKernel } from '../httpKernel';
import type { RouteSource } from '../routeCompiler';
import { APPLICATION_WEBHOOKS, DispatchOutboundWebhookJob } from '../webhooks';

import { type BillingOptions, billingRoutes } from './billing';
import { BILLING_RUNTIME_GRANTS, WEBHOOK_RUNTIME_GRANTS } from './schema';
import { webhookListener, webhookRoutes } from './webhookRoutes';

export interface IntegrationSelection {
	/** Stripe subscription sync. An object switches it on: its plans and event handler. */
	readonly billing?: boolean | BillingOptions;
	/** Outbound webhooks: subscription management and durable delivery. */
	readonly webhooks?: boolean;
}

function isPlainObject(value: unknown): value is object {
	return (
		typeof value === 'object' &&
		value !== null &&
		[Object.prototype, null].includes(Object.getPrototypeOf(value))
	);
}

/** Stripe price ids to plan names. */
function isPlans(value: unknown): boolean {
	return (
		isPlainObject(value) &&
		Object.entries(value).every(
			([price, plan]) => /^\S{1,255}$/u.test(price) && typeof plan === 'string' && plan.trim(),
		)
	);
}

export function composeIntegrations(
	{ billing = false, webhooks = false }: IntegrationSelection,
	workspaces: boolean,
) {
	if (
		typeof billing !== 'boolean' &&
		(typeof billing !== 'object' ||
			billing === null ||
			Object.keys(billing).some((key) => key !== 'onEvent' && key !== 'plans') ||
			(billing.plans !== undefined && !isPlans(billing.plans)) ||
			(billing.onEvent !== undefined && typeof billing.onEvent !== 'function'))
	) {
		throw bootRefusal('defineApplication: "billing" must be true, false or { plans, onEvent }.');
	}

	if (typeof webhooks !== 'boolean') {
		throw bootRefusal('defineApplication: "webhooks" must be true or false.');
	}

	const onEvent = typeof billing === 'object' ? billing.onEvent : undefined;

	const plans = typeof billing === 'object' ? Object.freeze({ ...billing.plans }) : undefined;

	const listeners: readonly DurableListener[] = webhooks ? [webhookListener] : [];

	const jobs: readonly JobManifestEntry[] = webhooks ? [DispatchOutboundWebhookJob] : [];

	return Object.freeze({
		billing: billing !== false,
		plans,
		webhooks,
		listeners,
		jobs,
		runtimeGrants: {
			...(billing === false ? {} : BILLING_RUNTIME_GRANTS),
			...(webhooks ? WEBHOOK_RUNTIME_GRANTS : {}),
		},
		/** The routes of what is on. */
		routes(
			dependencies: AppDependencies,
			kernel: HttpKernel,
			env: Readonly<Record<string, string | undefined>>,
		): RouteSource[] {
			const logger = () => dependencies.container.resolve(LOGGER_TOKEN);

			return [
				...(billing === false
					? []
					: [
							{
								name: 'billing routes',
								routes: billingRoutes(kernel, {
									workspaces,
									plans,
									onEvent,
									billing: dependencies.container.resolve(BILLING_TOKEN),
									secret: env.STRIPE_WEBHOOK_SECRET?.trim() ?? '',
									warn: (message) => logger().warn(message),
								}),
							},
						]),
				...(webhooks
					? [
							{
								name: 'webhook routes',
								routes: webhookRoutes(kernel, {
									workspaces,
									webhooks: dependencies.container.resolve(APPLICATION_WEBHOOKS),
									queue: dependencies.container.resolve(QUEUE_TOKEN),
								}),
							},
						]
					: []),
			];
		},
	});
}
