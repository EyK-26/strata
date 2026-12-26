import { createServiceToken } from '#core/contracts/token';

import type { ModuleServices } from './contracts';
import type { BillingService } from './integrations/billingService';
import type { UrlFor } from './router/types';

export const OUTBOX_TOKEN = createServiceToken<ModuleServices['outbox']>('application.outbox');

/** `url()` outside a request: resolve it in a job, a listener or a mailer. */
export const URL_TOKEN = createServiceToken<UrlFor>('application.url');

/** The frozen environment this boot was built from. */
export const ENVIRONMENT_TOKEN =
	createServiceToken<Readonly<Record<string, string | undefined>>>('application.environment');

/** `services.billing`, with whether it is on and the webhook secret. */
export const BILLING_TOKEN =
	createServiceToken<Readonly<BillingService & { enabled: boolean; stripeSecret: string }>>(
		'application.billing',
	);
