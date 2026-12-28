import { expect, test } from 'bun:test';

import type { JobContext, QueueDispatcher } from '#core/queue/index';
import { runWithWorkspace } from '#core/workspace/workspaceContext';

import {
	APPLICATION_WEBHOOKS,
	DispatchOutboundWebhookJob,
	OutboundWebhooks,
} from '../../../src/bootstrap/webhooks';
import { ServiceContainer } from '../../../src/core/contracts/container';

const env = { APP_ENV: 'test' };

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

	const options = { enabled: true, workspaces: false };

	expect(new OutboundWebhooks(DEV, options).allowPrivate).toBe(true);
	expect(new OutboundWebhooks({ ...DEV, APP_ENV: 'production' }, options).allowPrivate).toBe(false);
	expect(
		new OutboundWebhooks({ ...DEV, WEBHOOK_SIGNATURE_HEADER: ' X-Synthetic-Signature ' }, options)
			.signatureHeader,
	).toBe('x-synthetic-signature');
	expect(
		() => new OutboundWebhooks({ ...DEV, WEBHOOK_SIGNATURE_HEADER: 'signature' }, options),
	).toThrow('WEBHOOK_SIGNATURE_HEADER must be an x- prefixed HTTP field name.');
});

test('webhook dispatch requires workspace context and preserves a workspace-specific delivery id', async () => {
	const service = new OutboundWebhooks(env, { enabled: true, workspaces: true });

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

	await expect(dispatch()).rejects.toThrow('Workspace context is required.');
	expect(parameters).toEqual([]);
	await runWithWorkspace({ id: 1, slug: 'alpha' }, dispatch);
	await runWithWorkspace({ id: 1, slug: 'alpha' }, dispatch);
	await runWithWorkspace({ id: 2, slug: 'beta' }, dispatch);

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

test('a delivery job without a verified workspace sends no statement', async () => {
	const services = new ServiceContainer();

	services.set(
		APPLICATION_WEBHOOKS,
		new OutboundWebhooks(env, { enabled: true, workspaces: true }),
	);
	const job = new DispatchOutboundWebhookJob();

	let queries = 0;

	const database = {
		execute: async () => {
			queries++;

			return [];
		},
	} as unknown as NonNullable<JobContext['database']>;

	// Without a database, and with one but no workspace.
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
