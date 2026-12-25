import { createServiceToken } from '@getstrata/core/contracts/token';

/** The boot settings the HTTP layer and the operator commands read. */
interface RuntimeSettings {
	/** Empty when REDIS_URL is not set. */
	readonly redisUrl: string;
	readonly debug: boolean;
	readonly appUrl: string;
	readonly apiPrefix: string;
	readonly csrfTargetOrigin?: string;
}

const APPLICATION_SETTINGS = createServiceToken<RuntimeSettings>('application.settings');

const DEFAULT_APP_PORT = 3000;

export {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_AUTH_TOKEN,
	CORE_AUTH_USER_DIRECTORY_TOKEN,
	CORE_CACHE_TOKEN,
	CORE_EVENT_BUS_TOKEN,
	CORE_HTTP_CLEANUP_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	CORE_HTTP_THROTTLE_STORE_TOKEN,
	CORE_HTTP_THROTTLES_TOKEN,
	CORE_LOGGER_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
	CORE_PUBLIC_TENANCY_TOKEN,
	CORE_QUEUE_TOKEN,
	CORE_TENANT_RESOLVER_TOKEN,
	CORE_THROTTLE_QUOTA_POLICY_TOKEN,
} from '@getstrata/core/contracts/serviceTokens';

export type { RuntimeSettings };
export { APPLICATION_SETTINGS, DEFAULT_APP_PORT };
