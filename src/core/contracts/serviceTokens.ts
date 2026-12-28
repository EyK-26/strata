import type { AbilityChecker } from '../auth/abilityChecker';
import type { AuthReader } from '../auth/authReader';
import type { PolicyAuthorizer, PolicyRegistry } from '../auth/policy';
import type { EventDispatcher } from '../events/eventBusClass';
import type { ApplicationThrottles, ThrottleStore } from '../http/throttleMiddleware';
import type { LogWriter } from '../logging/logger';
import type { MailSender } from '../mail/mailer';
import type { PrometheusRegistry } from '../metrics/prometheus';
import type { Notifications } from '../notifications/types';
import type { FailedJobReplayer, QueueDispatcher } from '../queue/index';
import type { QueueServices } from '../queue/queueServices';
import type { Storage } from '../storage/storage';
import type { PublicTenancyOptions } from '../tenant/publicTenantHost';
import type { TracingRuntime } from '../tracing/otel';

import { createServiceToken } from './token';
import type { ServiceResolver } from './token';

export { CACHE_TOKEN } from '../cache/tokens';

const CORE_PUBLIC_TENANCY_TOKEN = createServiceToken<PublicTenancyOptions>('core.publicTenancy');

/** The application's one throttle store, created by the first limit that counts. */
interface SharedThrottleStore {
	/** True once the application stops: a count that arrives later admits nobody. */
	readonly closed: boolean;
	resolve(create: () => ThrottleStore): ThrottleStore;
	/** Forget every count this process holds, between two tests. */
	clear(): void;
}

const CORE_HTTP_THROTTLE_STORE_TOKEN =
	createServiceToken<SharedThrottleStore>('core.httpThrottleStore');

/** The validated `throttles` setting of the application. */
const CORE_HTTP_THROTTLES_TOKEN = createServiceToken<ApplicationThrottles>('core.httpThrottles');

const CORE_TRACING_RUNTIME_TOKEN = createServiceToken<TracingRuntime>('core.tracingRuntime');

const CORE_HTTP_METRICS_TOKEN = createServiceToken<PrometheusRegistry>('core.httpMetrics');

const LOGGER_TOKEN = createServiceToken<LogWriter>('core.logger');

const MAIL_TOKEN = createServiceToken<MailSender>('core.mail');

const NOTIFICATIONS_TOKEN = createServiceToken<Notifications>('core.notifications');

const STORAGE_TOKEN = createServiceToken<Storage>('core.storage');

const CORE_JSON_RESPONSE_POLICY_TOKEN =
	createServiceToken<Readonly<{ etagEnabled: boolean }>>('core.jsonResponsePolicy');

const FAILED_JOB_SERVICE_TOKEN = createServiceToken<QueueServices>('core.failedJobs');

const QUEUE_TOKEN = createServiceToken<QueueDispatcher>('core.queue');

/**
 * Failed-job replay for the queue bound to QUEUE_TOKEN. A provider that replaces that queue
 * binds its replayer here too; without one, replay through the replacement is unavailable.
 */
const CORE_FAILED_JOB_REPLAYER_TOKEN = createServiceToken<FailedJobReplayer>(
	'core.queue.failedJobReplayer',
);

const EVENTS_TOKEN = createServiceToken<EventDispatcher>('core.eventBus');

const CORE_POLICY_GATE_TOKEN = createServiceToken<PolicyAuthorizer>('core.policyGate');

const CORE_POLICY_REGISTRY_TOKEN = createServiceToken<PolicyRegistry>('core.policyRegistry');

const CORE_AUTH_TOKEN = createServiceToken<AuthReader>('core.auth');

const CORE_ABILITY_CHECKER_TOKEN = createServiceToken<AbilityChecker>('core.abilityChecker');

function resolveAbilityChecker(container: ServiceResolver): AbilityChecker {
	return container.resolve(CORE_ABILITY_CHECKER_TOKEN);
}

export type { SharedThrottleStore };
export {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_AUTH_TOKEN,
	EVENTS_TOKEN,
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_JSON_RESPONSE_POLICY_TOKEN,
	LOGGER_TOKEN,
	MAIL_TOKEN,
	NOTIFICATIONS_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	QUEUE_TOKEN,
	STORAGE_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
	FAILED_JOB_SERVICE_TOKEN,
	resolveAbilityChecker,
};
