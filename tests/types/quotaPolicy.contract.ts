import { defineApplication } from '#bootstrap/application';
/** Compiled by the type check; never executed. */
import { createMemoryThrottleStore } from '#core/http/memoryThrottleMiddleware';
import type { ThrottleQuotaPolicy } from '#core/http/throttleMiddleware';
import type { WorkspaceResolver } from '#core/workspace/requestWorkspace';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';

export function quotaContracts(): void {
	const workspace: WorkspaceContext = {
		id: 1,
		slug: 'campus',
		metadata: { entitlement: 'education', region: 'anywhere' },
	};

	const policy: ThrottleQuotaPolicy = ({ workspace, maxAttempts, identity, routeTemplate }) => {
		const value: unknown = workspace?.metadata?.entitlement;

		void [identity, routeTemplate, value];

		return maxAttempts;
	};

	defineApplication({ name: 'quota', throttles: { api: { quota: policy } } });
	// The policy of an inline setting is typed by the setting.
	defineApplication({
		name: 'quota',
		throttles: {
			api: { quota: ({ workspace, maxAttempts }) => (workspace ? maxAttempts : 1) },
			uploads: { maxAttempts: 10, decaySeconds: 60 },
		},
	});
	const resolver: WorkspaceResolver = async () => workspace;

	void resolver;
	// @ts-expect-error A quota policy must return a synchronous number.
	defineApplication({ name: 'quota', throttles: { api: { quota: async () => 1 } } });
	// @ts-expect-error Resolver results must include the workspace identity.
	const anonymous: WorkspaceResolver = async () => ({ slug: 'bad' });

	void anonymous;
	// @ts-expect-error Strings are not quotas.
	defineApplication({ name: 'quota', throttles: { api: { quota: () => 'high' } } });
}

export function boundedMemoryContracts(): void {
	const store = createMemoryThrottleStore({ maxBuckets: 100, pruneBatchSize: 4 });

	const retained: number = store.stats().retainedBuckets;

	store.dispose?.();
	void retained;
	// @ts-expect-error Capacity bounds are numeric.
	createMemoryThrottleStore({ maxBuckets: 'unbounded' });
}

import { createRedisThrottleConsumer } from '#core/http/redisThrottleStore';
import { createScimThrottleMiddleware } from '#core/http/scimThrottleMiddleware';

export function redisOwnershipContracts(): void {
	const options = {
		redisUrl: 'redis://local',
		maxAttempts: 1,
		decaySeconds: 60,
		commandTimeoutMs: 1000,
	};

	createScimThrottleMiddleware({
		store: createMemoryThrottleStore(),
		maxAttempts: 1,
		decaySeconds: 60,
		closed: () => false,
	});
	const consumer = createRedisThrottleConsumer(options);

	const closed: boolean = consumer.isDisposed();

	consumer.dispose();
	void closed;
}
