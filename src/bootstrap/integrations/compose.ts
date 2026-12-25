import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';
import { CORE_QUEUE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
/**
 * What `billing` and `webhooks` in `defineApplication` add to an application: routes, the durable
 * listener, the delivery job and the runtime grants of their tables.
 */
import type { DurableListener } from '@getstrata/core/events/outbox';

import { APPLICATION_BILLING } from '../application/services';
import { bootRefusal } from '../bootRefusal';
import type { AppDependencies } from '../contracts';
import type { JobManifestEntry } from '../discovery';
import { createHttpKernel } from '../httpKernel';
import { composeRouteMaps } from '../routeCompiler';
import { APPLICATION_WEBHOOKS, DispatchOutboundWebhookJob } from '../webhooks';

import { type BillingOptions, billingRoutes } from './billing';
import { BILLING_RUNTIME_GRANTS, WEBHOOK_RUNTIME_GRANTS } from './schema';
import { webhookListener, webhookRoutes } from './webhookRoutes';

export interface IntegrationSelection {
	/** Stripe subscription sync. An object switches it on and takes the app's event handler. */
	readonly billing?: boolean | BillingOptions;
	/** Outbound webhooks: subscription management and durable delivery. */
	readonly webhooks?: boolean;
}

export function composeIntegrations(
	{ billing = false, webhooks = false }: IntegrationSelection,
	tenancy: 'none' | 'rls',
) {
	if (
		typeof billing !== 'boolean' &&
		(typeof billing !== 'object' ||
			billing === null ||
			Object.keys(billing).some((key) => key !== 'onEvent') ||
			(billing.onEvent !== undefined && typeof billing.onEvent !== 'function'))
	) {
		throw bootRefusal('defineApplication: "billing" must be true, false or { onEvent }.');
	}

	if (typeof webhooks !== 'boolean') {
		throw bootRefusal('defineApplication: "webhooks" must be true or false.');
	}

	const rls = tenancy === 'rls';

	const onEvent = typeof billing === 'object' ? billing.onEvent : undefined;

	const listeners: readonly DurableListener[] = webhooks ? [webhookListener] : [];

	const jobs: readonly JobManifestEntry[] = webhooks ? [DispatchOutboundWebhookJob] : [];

	return Object.freeze({
		billing: billing !== false,
		webhooks,
		listeners,
		jobs,
		runtimeGrants: {
			...(billing === false ? {} : BILLING_RUNTIME_GRANTS),
			...(webhooks ? WEBHOOK_RUNTIME_GRANTS : {}),
		},
		/** The application's routes, with the routes of what is on. */
		routes(dependencies: AppDependencies, application: AppRouteDeclarations): AppRouteDeclarations {
			if (billing === false && !webhooks) {
				return application;
			}

			const kernel = createHttpKernel(dependencies);

			return composeRouteMaps(
				...(billing === false
					? []
					: [
							{
								name: 'billing routes',
								routes: billingRoutes(kernel, {
									rls,
									onEvent,
									secret: dependencies.container.resolve(APPLICATION_BILLING).stripeSecret,
								}),
							},
						]),
				...(webhooks
					? [
							{
								name: 'webhook routes',
								routes: webhookRoutes(kernel, {
									rls,
									webhooks: dependencies.container.resolve(APPLICATION_WEBHOOKS),
									queue: dependencies.container.resolve(CORE_QUEUE_TOKEN),
								}),
							},
						]
					: []),
				{ name: 'application routes', routes: application },
			);
		},
	});
}
