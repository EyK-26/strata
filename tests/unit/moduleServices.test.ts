import { expect, test } from 'bun:test';

import { QUEUE_TOKEN } from '@getstrata/core/contracts/serviceTokens';

import { OUTBOX_TOKEN } from '../../src/bootstrap/applicationTokens';
import { createModuleServices } from '../../src/bootstrap/moduleServices';
import { ServiceContainer } from '../../src/core/contracts/container';
import { inlineQueue } from '../helpers/inlineQueue';

import { createMockDependencies } from './testHelpers';

test('module capabilities resolve lazily to the services owned by their application', () => {
	const container = new ServiceContainer();

	const services = createModuleServices(createMockDependencies(container));

	const queue = inlineQueue();

	const outbox = { publish: async () => 'fixture-event-id' };

	expect(Object.isFrozen(services)).toBeTrue();
	container.set(QUEUE_TOKEN, queue);
	expect(services.queue).toBe(queue);
	expect(() => services.outbox).toThrow('application.outbox');
	container.set(OUTBOX_TOKEN, outbox);
	expect(services.outbox).toBe(outbox);
});
