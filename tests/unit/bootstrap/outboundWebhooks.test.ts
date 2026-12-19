import { expect, test } from 'bun:test';

import { ServiceContainer } from '@getstrata/core/contracts/container';
import type { SelectedSession } from '@getstrata/core/contracts/persistence';
import type { QueueDispatcher } from '@getstrata/core/queue';
import { runWithTenant } from '@getstrata/core/tenant/tenantContext';

import {
	APPLICATION_WEBHOOKS,
	DispatchOutboundWebhookJob,
	OutboundWebhooks,
} from '../../../src/bootstrap/webhooks';

const env = { TENANCY_DRIVER: 'rls', FEATURE_WEBHOOKS: 'true', APP_ENV: 'test' };

test('webhook dispatch requires tenant context and preserves a workspace-specific delivery id', async () => {
	const service = new OutboundWebhooks(env);

	const parameters: Array<unknown[]> = [];

	const database = {
		execute: async ({ params }: { params: unknown[] }) => {
			parameters.push(params);

			return [{ id: 1 }];
		},
	} as unknown as SelectedSession;

	const messages: object[] = [];

	const queue: QueueDispatcher = {
		async dispatch(_job, payload) {
			messages.push(payload);
		},
	};

	const dispatch = () =>
		service.dispatch(database, queue, 'order.created', { id: 7 }, { id: 'public-event' });

	await expect(dispatch()).rejects.toThrow('Tenant context is required.');
	expect(parameters).toEqual([]);
	await runWithTenant({ id: 1, slug: 'alpha' }, dispatch);
	await runWithTenant({ id: 1, slug: 'alpha' }, dispatch);
	await runWithTenant({ id: 2, slug: 'beta' }, dispatch);

	expect(parameters).toEqual([
		['order.created', null, 1],
		['order.created', null, 1],
		['order.created', null, 2],
	]);
	expect(messages[0]).toEqual(messages[1]);
	expect(messages[0]).not.toEqual(messages[2]);
	expect(messages[0]).toMatchObject({
		webhookId: 1,
		body: '{"event":"order.created","data":{"id":7}}',
	});
	expect(Object.keys(messages[0] ?? {}).sort()).toEqual([
		'body',
		'deliveryId',
		'event',
		'webhookId',
	]);
});

test('tenant job refuses database work without verified tenancy', async () => {
	const services = new ServiceContainer();

	services.set(APPLICATION_WEBHOOKS, new OutboundWebhooks(env));
	const job = new DispatchOutboundWebhookJob();

	await expect(
		job.handle(
			{ webhookId: 1, event: 'order.created', body: '{}', deliveryId: 'a'.repeat(64) },
			{
				jobId: 'synthetic-job',
				signal: new AbortController().signal,
				services,
			},
		),
	).rejects.toThrow('Webhook delivery requires its verified database scope.');
});
