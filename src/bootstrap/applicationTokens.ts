import { createServiceToken } from '@getstrata/core/contracts/token';

import type { ModuleServices } from './contracts';
import type { UrlFor } from './router/types';

export const OUTBOX_TOKEN = createServiceToken<ModuleServices['outbox']>('application.outbox');

/** `url()` outside a request: resolve it in a job, a listener or a mailer. */
export const URL_TOKEN = createServiceToken<UrlFor>('application.url');

/** The frozen environment this boot was built from. */
export const ENVIRONMENT_TOKEN =
	createServiceToken<Readonly<Record<string, string | undefined>>>('application.environment');

export const BILLING_TOKEN =
	createServiceToken<Readonly<{ enabled: boolean; stripeSecret: string }>>('application.billing');
