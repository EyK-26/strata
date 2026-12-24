import { createServiceToken } from '@getstrata/core/contracts/token';
import type { EventBus } from '@getstrata/core/events';

/** The bus listeners subscribe to. Applications publish through CORE_EVENT_BUS_TOKEN. */
export const LISTENABLE_EVENT_BUS_TOKEN = createServiceToken<EventBus>('bootstrap.events');
