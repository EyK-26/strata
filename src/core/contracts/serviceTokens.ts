import { createServiceToken } from '@getstrata/core/contracts/token';

import type { AbilityChecker } from '../auth/abilityChecker';
import type { AuthReader } from '../auth/authReader';
import type { PolicyAuthorizer, PolicyRegistry } from '../auth/policy';
import type { EventDispatcher } from '../events/eventBusClass';
import type {
	NamedThrottles,
	ThrottleQuotaPolicy,
	ThrottleStore,
} from '../http/throttleMiddleware';
import type { LogWriter } from '../logging/logger';
import type { MailSender } from '../mail/mailer';
import type { PrometheusRegistry } from '../metrics/prometheus';
import type { FailedJobReplayer, QueueDispatcher } from '../queue/index';
import type { QueueServices } from '../queue/queueServices';
import type { Storage } from '../storage/storage';
import type { PublicTenancyOptions, TenantResolver } from '../tenant/tenantMiddleware';
import type { TracingRuntime } from '../tracing/otel';

import type { AuthAccountLookup } from './authUserDirectory';
import type { ConfigStoreLike, ServiceContainerLike } from './container';

export { CORE_CACHE_TOKEN } from '@getstrata/core/cache/tokens';

const CORE_THROTTLE_QUOTA_POLICY_TOKEN = createServiceToken<ThrottleQuotaPolicy>(
	'core.throttleQuotaPolicy',
);

const CORE_PUBLIC_TENANCY_TOKEN = createServiceToken<PublicTenancyOptions>('core.publicTenancy');

const CORE_TENANT_RESOLVER_TOKEN = createServiceToken<TenantResolver>('core.tenantResolver');

const CORE_HTTP_CLEANUP_TOKEN =
	createServiceToken<(cleanup: () => void) => void>('core.httpCleanup');

/** The application's one throttle store, created by the first HTTP kernel that needs it. */
interface SharedThrottleStore {
	resolve(create: () => ThrottleStore): ThrottleStore;
}

const CORE_HTTP_THROTTLE_STORE_TOKEN =
	createServiceToken<SharedThrottleStore>('core.httpThrottleStore');

/** The application's named route throttles; bind the result of `defineThrottles`. */
const CORE_HTTP_THROTTLES_TOKEN = createServiceToken<NamedThrottles>('core.httpThrottles');

const CORE_TRACING_RUNTIME_TOKEN = createServiceToken<TracingRuntime>('core.tracingRuntime');

const CORE_HTTP_METRICS_TOKEN = createServiceToken<PrometheusRegistry>('core.httpMetrics');

const CORE_LOGGER_TOKEN = createServiceToken<LogWriter>('core.logger');

const CORE_MAIL_TOKEN = createServiceToken<MailSender>('core.mail');

const CORE_STORAGE_TOKEN = createServiceToken<Storage>('core.storage');

const CORE_JSON_RESPONSE_POLICY_TOKEN =
	createServiceToken<Readonly<{ etagEnabled: boolean }>>('core.jsonResponsePolicy');

const CORE_CONFIG_TOKEN = createServiceToken<ConfigStoreLike>('core.config');

const FAILED_JOB_SERVICE_TOKEN = createServiceToken<QueueServices>('core.failedJobs');

const CORE_QUEUE_TOKEN = createServiceToken<QueueDispatcher>('core.queue');

/**
 * Failed-job replay for the queue bound to CORE_QUEUE_TOKEN. A provider that replaces that queue
 * binds its replayer here too; without one, replay through the replacement is unavailable.
 */
const CORE_FAILED_JOB_REPLAYER_TOKEN = createServiceToken<FailedJobReplayer>(
	'core.queue.failedJobReplayer',
);

const CORE_EVENT_BUS_TOKEN = createServiceToken<EventDispatcher>('core.eventBus');

const CORE_POLICY_GATE_TOKEN = createServiceToken<PolicyAuthorizer>('core.policyGate');

const CORE_POLICY_REGISTRY_TOKEN = createServiceToken<PolicyRegistry>('core.policyRegistry');

const CORE_AUTH_TOKEN = createServiceToken<AuthReader>('core.auth');

const CORE_ABILITY_CHECKER_TOKEN = createServiceToken<AbilityChecker>('core.abilityChecker');

const CORE_AUTH_USER_DIRECTORY_TOKEN =
	createServiceToken<AuthAccountLookup>('core.authUserDirectory');

function isAbilityChecker(value: unknown): value is AbilityChecker {
	if (!value || typeof value !== 'object') {
		return false;
	}

	return (
		'tokenCan' in value &&
		typeof value.tokenCan === 'function' &&
		'requireAbility' in value &&
		typeof value.requireAbility === 'function'
	);
}

function isAuthUserDirectory(value: unknown): value is AuthAccountLookup {
	if (!value || typeof value !== 'object') {
		return false;
	}

	return 'findByIdOrThrow' in value && typeof value.findByIdOrThrow === 'function';
}

function resolveAbilityChecker(container: ServiceContainerLike): AbilityChecker {
	return container.resolve(CORE_ABILITY_CHECKER_TOKEN);
}

function resolveAuthUserDirectory(container: ServiceContainerLike): AuthAccountLookup | null {
	if (!container.has(CORE_AUTH_USER_DIRECTORY_TOKEN)) {
		return null;
	}

	const directory = container.resolve(CORE_AUTH_USER_DIRECTORY_TOKEN);

	if (!isAuthUserDirectory(directory)) {
		throw new TypeError('Invalid auth account lookup capability.');
	}

	return directory;
}

export type { SharedThrottleStore };
export {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_AUTH_TOKEN,
	CORE_AUTH_USER_DIRECTORY_TOKEN,
	CORE_CONFIG_TOKEN,
	CORE_EVENT_BUS_TOKEN,
	CORE_FAILED_JOB_REPLAYER_TOKEN,
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_JSON_RESPONSE_POLICY_TOKEN,
	CORE_LOGGER_TOKEN,
	CORE_MAIL_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	CORE_QUEUE_TOKEN,
	CORE_STORAGE_TOKEN,
	CORE_TENANT_RESOLVER_TOKEN,
	CORE_THROTTLE_QUOTA_POLICY_TOKEN,
	CORE_TRACING_RUNTIME_TOKEN,
	FAILED_JOB_SERVICE_TOKEN,
	isAbilityChecker,
	isAuthUserDirectory,
	resolveAbilityChecker,
	resolveAuthUserDirectory,
};
