import { expect, test } from 'bun:test';

import type { JobContext, QueueDispatcher } from '#core/queue/index';
import { runWithTenant } from '#core/tenant/tenantContext';

import {
	APPLICATION_WEBHOOKS,
	DispatchOutboundWebhookJob,
	OutboundWebhooks,
} from '../../../src/bootstrap/webhooks';
import { ServiceContainer } from '../../../src/core/contracts/container';

const env = { TENANCY_DRIVER: 'rls', APP_ENV: 'test' };

test('webhook jobs validate their payload before resolving services or attempting delivery', async () => {
	const job = new DispatchOutboundWebhookJob();

	const payload = {
		webhookId: 1,
		event: 'order.created',
		body: '{}',
		deliveryId: 'a'.repeat(64),
	};

	for (const invalid of [
		{ webhookId: 0 },
		{ webhookId: 1.5 },
		{ webhookId: 2147483648 },
		{ event: '*' },
		{ event: 'x'.repeat(129) },
		{ body: JSON.parse('null') },
		{ deliveryId: 'a'.repeat(63) },
		{ deliveryId: 'A'.repeat(64) },
	]) {
		await expect(job.handle({ ...payload, ...invalid })).rejects.toThrow(
			'Invalid webhook.dispatch payload.',
		);
	}

	await expect(job.handle(payload)).rejects.toThrow(
		'Webhook delivery requires an owned queue invocation.',
	);
});

test('outbound webhook configuration only permits private destinations in development', () => {
	const DEV = { ...env, APP_ENV: 'development', WEBHOOK_ALLOW_PRIVATE: 'true' };

	expect(new OutboundWebhooks(DEV, true).allowPrivate).toBe(true);
	expect(new OutboundWebhooks({ ...DEV, APP_ENV: 'production' }, true).allowPrivate).toBe(false);
	expect(
		new OutboundWebhooks({ ...DEV, WEBHOOK_SIGNATURE_HEADER: ' X-Synthetic-Signature ' }, true)
			.signatureHeader,
	).toBe('x-synthetic-signature');
	expect(
		() => new OutboundWebhooks({ ...DEV, WEBHOOK_SIGNATURE_HEADER: 'signature' }, true),
	).toThrow('WEBHOOK_SIGNATURE_HEADER must be an x- prefixed HTTP field name.');
});

test('webhook dispatch requires tenant context and preserves a workspace-specific delivery id', async () => {
	const service = new OutboundWebhooks(env, true);

	const parameters: Array<unknown[]> = [];

	const database = {
		execute: async ({ params }: { params: unknown[] }) => {
			parameters.push(params);

			return [{ id: 1 }];
		},
	} as unknown as NonNullable<JobContext['database']>;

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

	services.set(APPLICATION_WEBHOOKS, new OutboundWebhooks(env, true));
	const job = new DispatchOutboundWebhookJob();

	let queries = 0;

	const database = {
		execute: async () => {
			queries++;

			return [];
		},
	} as unknown as NonNullable<JobContext['database']>;

	// Without a database, and with one but no tenant.
	for (const scope of [{}, { database }]) {
		await expect(
			job.handle(
				{ webhookId: 1, event: 'order.created', body: '{}', deliveryId: 'a'.repeat(64) },
				{ jobId: 'synthetic-job', signal: new AbortController().signal, services, ...scope },
			),
		).rejects.toThrow('Webhook delivery requires its verified database scope.');
	}

	expect(queries).toBe(0);
});
