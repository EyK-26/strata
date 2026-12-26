import { defineApplication } from '#bootstrap/application';
/** Checked against source and packed packages; never executed. */
import { createThrottleMiddleware, type ThrottleQuotaPolicy } from '#core/http/throttleMiddleware';
import type { TenantContext } from '#core/tenant/tenantContext';
import type { TenantResolver } from '#core/tenant/tenantMiddleware';

export function quotaContracts(): void {
	const tenant: TenantContext = {
		id: 1,
		slug: 'campus',
		metadata: { entitlement: 'education', region: 'anywhere' },
	};

	const policy: ThrottleQuotaPolicy = ({ tenant, maxAttempts, identity, routeTemplate }) => {
		const value: unknown = tenant?.metadata?.entitlement;

		void [identity, routeTemplate, value];

		return maxAttempts;
	};

	defineApplication({ name: 'quota', throttles: { api: { quota: policy } } });
	// The policy of an inline setting is typed by the setting.
	defineApplication({
		name: 'quota',
		throttles: {
			api: { quota: ({ tenant, maxAttempts }) => (tenant ? maxAttempts : 1) },
			uploads: { maxAttempts: 10, decaySeconds: 60 },
		},
	});
	const resolver: TenantResolver = async () => tenant;

	void resolver;
	// @ts-expect-error A quota policy must return a synchronous number.
	defineApplication({ name: 'quota', throttles: { api: { quota: async () => 1 } } });
	// @ts-expect-error Resolver results must include the tenant identity.
	const anonymous: TenantResolver = async () => ({ slug: 'bad' });

	void anonymous;
	createThrottleMiddleware({
		redisUrl: 'redis://local',
		maxAttempts: 1,
		decaySeconds: 60,
		quotaPolicy: policy,
	});
	createThrottleMiddleware({
		redisUrl: 'redis://local',
		maxAttempts: 1,
		decaySeconds: 60,
		// @ts-expect-error Strings are not quotas.
		quotaPolicy: () => 'high',
	});
}

import { createMemoryThrottleMiddleware } from '#core/http/memoryThrottleMiddleware';

export function boundedMemoryContracts(): void {
	const throttle = createMemoryThrottleMiddleware({
		maxAttempts: 1,
		decaySeconds: 60,
		maxBuckets: 100,
		pruneBatchSize: 4,
	});

	const retained: number = throttle.stats().retainedBuckets;

	throttle.dispose();
	void retained;
	// @ts-expect-error Capacity bounds are numeric.
	createMemoryThrottleMiddleware({ maxAttempts: 1, decaySeconds: 60, maxBuckets: 'unbounded' });
}

import * as login from '#core/http/loginThrottleMiddleware';
import { createRedisThrottleConsumer } from '#core/http/redisThrottleStore';
import { createScimThrottleMiddleware } from '#core/http/scimThrottleMiddleware';

export function redisOwnershipContracts(): void {
	const options = {
		redisUrl: 'redis://local',
		maxAttempts: 1,
		decaySeconds: 60,
		commandTimeoutMs: 1000,
	};

	createThrottleMiddleware(options).dispose();
	// @ts-expect-error Raw login middleware is not a public route policy.
	login.createLoginThrottleMiddleware(options);
	createScimThrottleMiddleware(options).dispose();
	const consumer = createRedisThrottleConsumer(options);

	const closed: boolean = consumer.isDisposed();

	consumer.dispose();
	void closed;
}
