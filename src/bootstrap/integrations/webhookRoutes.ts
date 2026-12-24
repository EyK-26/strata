/**
 * Outbound webhooks, on with `webhooks` in `defineApp`: subscription management routes and the
 * durable listener that turns a published `webhook.publish` event into deliveries.
 */
import type { BusinessRouteHandler } from '@getstrata/bootstrap/persistenceContracts';
import { CORE_QUEUE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { BadRequestError } from '@getstrata/core/errors/http';
import type { DurableListener } from '@getstrata/core/events/outbox';
import { jsonResponse } from '@getstrata/core/http/response';
import type { QueueDispatcher } from '@getstrata/core/queue';

import type { AppRouteMap } from '../contracts';
import type { HttpKernel } from '../httpKernel';
import { defineRoutes } from '../namedRoutes';
import { APPLICATION_WEBHOOKS, type OutboundWebhooks } from '../webhooks';

/** Publish `webhook.publish` with `{ event, data }` inside the business transaction. */
export const webhookListener: DurableListener = {
	name: 'webhook.publish',
	event: 'webhook.publish',
	async handle(event, { database, services }) {
		const payload = event.payload;

		if (
			!payload ||
			typeof payload !== 'object' ||
			!('event' in payload) ||
			typeof payload.event !== 'string'
		) {
			throw new TypeError('Webhook publication requires an event name.');
		}

		await services
			.resolve(APPLICATION_WEBHOOKS)
			.dispatch(
				database,
				services.resolve(CORE_QUEUE_TOKEN),
				payload.event,
				'data' in payload ? payload.data : null,
				{ id: event.id },
			);
	},
};

function positiveId(value: unknown): number {
	const id = typeof value === 'string' && /^\d{1,10}$/u.test(value) ? Number(value) : 0;

	if (id < 1 || id > 2147483647) {
		throw new BadRequestError('Invalid webhook subscription id.');
	}

	return id;
}

function subscriptionId(request: Request): number {
	const params = 'params' in request ? request.params : undefined;

	return positiveId(params && typeof params === 'object' && 'id' in params ? params.id : undefined);
}

const webhookRoutePaths = defineRoutes(
	{
		list: { method: 'GET', path: '/' },
		store: { method: 'POST', path: '/' },
		subscription: {
			prefix: '/:id',
			routes: {
				remove: { method: 'DELETE', path: '/' },
				deliveries: { method: 'GET', path: '/deliveries' },
				test: { method: 'POST', path: '/test' },
			},
		},
	},
	'/api/v1/webhooks',
);

const identifier = { type: 'integer', minimum: 1, maximum: 2147483647 } as const;

const idParameter = { name: 'id', in: 'path', required: true, schema: identifier } as const;

const invalid = { description: 'Invalid webhook subscription id' };

const missing = { description: 'Webhook subscription not found' };

const subscriptionSchema = {
	type: 'object',
	required: ['id', 'url', 'events', 'created_at'],
	properties: {
		id: identifier,
		url: { type: 'string', format: 'uri' },
		events: { type: 'string' },
		created_at: { type: 'string', format: 'date-time' },
	},
};

export function webhookRoutes(
	kernel: HttpKernel,
	{
		webhooks,
		queue,
		rls,
	}: {
		readonly webhooks: OutboundWebhooks;
		readonly queue: QueueDispatcher;
		readonly rls: boolean;
	},
): AppRouteMap {
	const controller: Record<
		'list' | 'store' | 'remove' | 'diagnostics' | 'sendTest',
		BusinessRouteHandler
	> = {
		list: async (request, ports) => {
			const after = new URL(request.url).searchParams.get('after');

			return jsonResponse(
				await webhooks.list(ports.database, after === null ? 0 : positiveId(after)),
			);
		},
		store: async (request, ports) => {
			const input: unknown = await request.json().catch(() => null);

			const subscription = await webhooks.subscribe(ports.database, input);

			return jsonResponse(subscription, { status: 201, headers: { 'cache-control': 'no-store' } });
		},
		remove: async (request, ports) => {
			await webhooks.remove(ports.database, subscriptionId(request));

			return new Response(null, { status: 204 });
		},
		diagnostics: async (request, ports) =>
			jsonResponse(await webhooks.diagnostics(ports.database, subscriptionId(request))),
		sendTest: async (request, ports) => {
			await webhooks.dispatch(
				ports.database,
				queue,
				'webhook.test',
				{ message: 'Test delivery' },
				{ webhookId: subscriptionId(request) },
			);

			return jsonResponse({ accepted: true }, { status: 202 });
		},
	};

	const policy = rls
		? ({ auth: 'required', ability: 'workspace:manage' } as const)
		: ({ auth: 'required', admin: true } as const);

	// An API token needs one of these besides what its account may do.
	const read = { tokenAbility: 'webhooks:read' } as const;

	const write = { tokenAbility: 'webhooks:write' } as const;

	return webhookRoutePaths.group(
		kernel,
		{
			list: {
				handle: controller.list,
				options: {
					...read,
					openApi: {
						summary: 'List webhook subscriptions',
						parameters: [
							{
								name: 'after',
								in: 'query',
								schema: identifier,
								description: 'List subscriptions after this identifier.',
							},
						],
						responses: {
							200: {
								description: 'Webhook subscriptions',
								content: {
									'application/json': { schema: { type: 'array', items: subscriptionSchema } },
								},
							},
							400: invalid,
						},
					},
				},
			},
			store: {
				handle: controller.store,
				options: {
					...write,
					openApi: {
						summary: 'Create a webhook subscription',
						requestBody: {
							required: true,
							content: { 'application/json': { schema: webhooks.subscriptionInputSchema } },
						},
						responses: {
							201: {
								description: 'Subscription and one-time signing secret',
								content: {
									'application/json': {
										schema: {
											allOf: [
												subscriptionSchema,
												{
													type: 'object',
													properties: { signingSecret: { type: 'string' } },
													required: ['signingSecret'],
												},
											],
										},
									},
								},
							},
							400: { description: 'Invalid subscription' },
						},
					},
				},
			},
			'subscription.remove': {
				handle: controller.remove,
				options: {
					...write,
					openApi: {
						summary: 'Remove a webhook subscription',
						parameters: [idParameter],
						responses: {
							204: { description: 'Subscription removed' },
							400: invalid,
							404: missing,
						},
					},
				},
			},
			'subscription.deliveries': {
				handle: controller.diagnostics,
				options: {
					...read,
					openApi: {
						summary: 'Read delivery attempts',
						parameters: [idParameter],
						responses: {
							200: {
								description: 'Latest delivery attempts',
								content: {
									'application/json': { schema: { type: 'array', items: { type: 'object' } } },
								},
							},
							400: invalid,
						},
					},
				},
			},
			'subscription.test': {
				handle: controller.sendTest,
				options: {
					...write,
					openApi: {
						summary: 'Queue a test delivery',
						parameters: [idParameter],
						responses: {
							202: {
								description: 'Test accepted',
								content: {
									'application/json': {
										schema: {
											type: 'object',
											properties: { accepted: { const: true } },
											required: ['accepted'],
										},
									},
								},
							},
							400: invalid,
							404: missing,
						},
					},
				},
			},
		},
		policy,
	);
}
