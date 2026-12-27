import { createServiceToken } from '#core/contracts/token';

import type { ModuleServices } from './contracts';
import type { BillingService } from './integrations/billingService';
import type { UrlFor } from './router/types';
import type { LinkSettings } from './signedLinks';
import type { WorkspaceService } from './workspaceService';

export const OUTBOX_TOKEN = createServiceToken<ModuleServices['outbox']>('application.outbox');

/** The path of a named route, what a handler's `url` gives; `services.url` adds the origin. */
export const URL_TOKEN = createServiceToken<UrlFor>('application.url');

/** Where `url()` and `signedUrl()` links lead, and what signs the latter. */
export const LINKS_TOKEN = createServiceToken<LinkSettings>('application.links');

/** `services.workspaces`. */
export const WORKSPACES_TOKEN = createServiceToken<WorkspaceService>('application.workspaces');

/** The frozen environment this boot was built from. */
export const ENVIRONMENT_TOKEN =
	createServiceToken<Readonly<Record<string, string | undefined>>>('application.environment');

/** `services.billing`, with whether it is on and the webhook secret. */
export const BILLING_TOKEN =
	createServiceToken<Readonly<BillingService & { enabled: boolean; stripeSecret: string }>>(
		'application.billing',
	);
