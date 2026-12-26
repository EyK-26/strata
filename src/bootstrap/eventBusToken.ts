import { createServiceToken } from '#core/contracts/token';
import type { EventBus } from '#core/events/index';

import type { ModuleServices } from './contracts';

/** The bus listeners subscribe to. Applications publish through EVENTS_TOKEN. */
export const LISTENABLE_EVENT_BUS_TOKEN = createServiceToken<EventBus>('bootstrap.events');

/** The `services` event listeners receive. */
export const LISTENER_SERVICES_TOKEN = createServiceToken<ModuleServices>(
	'bootstrap.listenerServices',
);
