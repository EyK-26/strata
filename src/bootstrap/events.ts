import { valueService } from '#core/contracts/services';
import { EventBus } from '#core/events/index';

import { EVENTS_TOKEN } from './config';
import { LISTENABLE_EVENT_BUS_TOKEN } from './eventBusToken';

/** Non-ORM custom events keep one explicit app-owned dispatcher. */
export function createEventBindings() {
	const bus = new EventBus();

	return Object.freeze([
		valueService(LISTENABLE_EVENT_BUS_TOKEN, bus),
		valueService(EVENTS_TOKEN, bus),
	]);
}

export { EVENTS_TOKEN };
