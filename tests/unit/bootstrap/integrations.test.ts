import { expect, test } from 'bun:test';

import { createBillingService } from '../../../src/bootstrap/integrations/billingService';
import { composeIntegrations } from '../../../src/bootstrap/integrations/compose';

test('nothing is added while billing and webhooks are off', () => {
	const off = composeIntegrations({}, true);

	expect([off.billing, off.webhooks, off.listeners, off.jobs, off.runtimeGrants]).toEqual([
		false,
		false,
		[],
		[],
		{},
	]);
});

test('webhooks add the publish listener, the delivery job and the grants of their tables', () => {
	const on = composeIntegrations({ webhooks: true }, true);

	expect(on.listeners.map((listener) => listener.event)).toEqual(['webhook.publish']);
	expect(on.jobs.map((job) => ('jobName' in job ? job.jobName : undefined))).toEqual([
		'webhook.dispatch',
	]);
	expect(Object.keys(on.runtimeGrants)).toEqual(['webhook_deliveries', 'webhooks']);
	expect(Object.keys(composeIntegrations({ billing: true }, true).runtimeGrants)).toEqual([
		'stripe_customer',
		'stripe_webhook_event',
		'subscription',
	]);
});

test.each([
	{ billing: 'yes' },
	{ billing: { onevent: async () => {} } },
	{ billing: { onEvent: 'handler' } },
	{ billing: { plans: ['price_1'] } },
	{ billing: { plans: { price_1: '' } } },
	{ billing: { plans: { price_1: 3 } } },
	{ billing: { plans: { 'price 1': 'pro' } } },
	{ billing: { plans: new Map([['price_1', 'pro']]) } },
	{ webhooks: {} },
])('refuses %p', (selection) => {
	expect(() => composeIntegrations(selection as never, false)).toThrow('defineApplication: ');
});

test('billing calls refuse while billing is off', async () => {
	const billing = createBillingService({
		enabled: false,
		workspaces: false,
		invoke: async () => {
			throw new Error('nothing is read');
		},
	});

	await expect(billing.subscription(1)).rejects.toThrow('Billing is off');
	await expect(billing.linkCustomer('cus_1', 1)).rejects.toThrow('Billing is off');
});
