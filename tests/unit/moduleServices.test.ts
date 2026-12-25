import { expect, test } from 'bun:test';

import { CORE_QUEUE_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { ViewRenderer } from '@getstrata/core/view';
import { CORE_VIEW_RENDERER_TOKEN } from '@getstrata/core/view/tokens';

import { APPLICATION_OUTBOX, createModuleServices } from '../../src/bootstrap/moduleServices';
import { ServiceContainer } from '../../src/core/contracts/container';
import { inlineQueue } from '../helpers/inlineQueue';

import { createMockDependencies } from './testHelpers';

test('module capabilities resolve lazily to the services owned by their application', () => {
	const container = new ServiceContainer();

	const services = createModuleServices(createMockDependencies(container));

	const queue = inlineQueue();

	const outbox = { publish: async () => 'fixture-event-id' };

	const views = new ViewRenderer({ render: async (name) => `<main>${name}</main>` });

	expect(Object.isFrozen(services)).toBeTrue();
	container.set(CORE_QUEUE_TOKEN, queue);
	expect(services.queue).toBe(queue);
	expect(() => services.outbox).toThrow('application.outbox');
	expect(() => services.views).toThrow('core.viewRenderer');
	container.set(APPLICATION_OUTBOX, outbox);
	container.set(CORE_VIEW_RENDERER_TOKEN, views);
	expect(services.outbox).toBe(outbox);
	expect(services.views).toBe(views);
});
