import { expect, test } from 'bun:test';

import { composeIntegrations } from '../../../src/bootstrap/integrations/compose';

test('nothing is added while billing and webhooks are off', () => {
	const off = composeIntegrations({}, 'rls');

	expect([off.billing, off.webhooks, off.listeners, off.jobs, off.runtimeGrants]).toEqual([
		false,
		false,
		[],
		[],
		{},
	]);
});

test('webhooks add the publish listener, the delivery job and the grants of their tables', () => {
	const on = composeIntegrations({ webhooks: true }, 'rls');

	expect(on.listeners.map((listener) => listener.event)).toEqual(['webhook.publish']);
	expect(on.jobs.map((job) => ('jobName' in job ? job.jobName : undefined))).toEqual([
		'webhook.dispatch',
	]);
	expect(Object.keys(on.runtimeGrants)).toEqual(['webhook_deliveries', 'webhooks']);
	expect(Object.keys(composeIntegrations({ billing: true }, 'rls').runtimeGrants)).toEqual([
		'stripe_customer_workspace',
		'stripe_webhook_event',
		'subscription',
	]);
});

test.each([
	{ billing: 'yes' },
	{ billing: { onevent: async () => {} } },
	{ billing: { onEvent: 'handler' } },
	{ webhooks: {} },
])('refuses %p', (selection) => {
	expect(() => composeIntegrations(selection as never, 'none')).toThrow('defineApplication: ');
});
