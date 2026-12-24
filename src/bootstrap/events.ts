import { valueService } from '@getstrata/core/contracts/services';
import { EventBus, type EventDispatcher } from '@getstrata/core/events';

import { CORE_EVENT_BUS_TOKEN } from './config';
import type { ServiceProvider } from './contracts';
import { LISTENABLE_EVENT_BUS_TOKEN } from './eventBusToken';

/** Non-ORM custom events keep one explicit app-owned dispatcher. */
export function createEventBindings() {
	const bus = new EventBus();

	return Object.freeze([
		valueService(LISTENABLE_EVENT_BUS_TOKEN, bus),
		valueService(CORE_EVENT_BUS_TOKEN, bus),
	]);
}

export function createEventsProvider(bus: EventDispatcher): ServiceProvider {
	return {
		name: 'core.events',
		register({ container }) {
			container.set(CORE_EVENT_BUS_TOKEN, bus);
		},
	};
}

export { CORE_EVENT_BUS_TOKEN };
