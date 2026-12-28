import { QUEUE_TOKEN } from '#core/contracts/serviceTokens';
import { BadRequestError } from '#core/errors/http';
import type { DurableListener } from '#core/events/outbox/index';
import { API_PREFIX } from '#core/http/apiPrefix';
import { jsonResponse } from '#core/http/response';
import { parseJsonBody } from '#core/http/validation';
import type { QueueDispatcher } from '#core/queue/index';

import type { AppRouteMap } from '../contracts';
import type { HttpKernel } from '../httpKernel';
/**
 * Outbound webhooks, on with `webhooks` in `defineApplication`: subscription management routes and the
 * durable listener that turns a published `webhook.publish` event into deliveries.
 */
import type { BusinessRouteHandler } from '../persistenceContracts';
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
				services.resolve(QUEUE_TOKEN),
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
		workspaces,
	}: {
		readonly webhooks: OutboundWebhooks;
		readonly queue: QueueDispatcher;
		readonly workspaces: boolean;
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
			const input = await parseJsonBody(request, (payload) => payload);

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

	const policy = workspaces
		? ({ auth: 'required', ability: 'workspace:manage' } as const)
		: ({ auth: 'required', admin: true } as const);

	// An API token needs one of these besides what its account may do.
	const read = { tokenAbility: 'webhooks:read' } as const;

	const write = { tokenAbility: 'webhooks:write' } as const;

	return {
		[`${API_PREFIX}/webhooks`]: {
			GET: kernel.route(controller.list, {
				...policy,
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
			}),
			POST: kernel.route(controller.store, {
				...policy,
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
			}),
		},
		[`${API_PREFIX}/webhooks/:id`]: {
			DELETE: kernel.route(controller.remove, {
				...policy,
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
			}),
		},
		[`${API_PREFIX}/webhooks/:id/deliveries`]: {
			GET: kernel.route(controller.diagnostics, {
				...policy,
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
			}),
		},
		[`${API_PREFIX}/webhooks/:id/test`]: {
			POST: kernel.route(controller.sendTest, {
				...policy,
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
			}),
		},
	};
}
