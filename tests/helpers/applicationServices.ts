import type { PersistenceInvocation } from '#core/contracts/persistence';
import type { ServiceResolver } from '#core/contracts/token';

import { resolveApplicationServiceConfig } from '../../src/bootstrap/application/configuration';
import { createApplicationLogging } from '../../src/bootstrap/application/logging';
import { createApplicationServices } from '../../src/bootstrap/application/services';

type Options = Parameters<typeof createApplicationServices>[2];

const noServices: ServiceResolver = Object.freeze({
	has: () => false,
	resolve(): never {
		throw new Error('This fixture resolves no service for its jobs.');
	},
});

/** The application services as a boot declares them, with settings resolved from `env`. */
export function applicationServices(
	env: Readonly<Record<string, string | undefined>>,
	invoke: PersistenceInvocation,
	root: string,
	{ tenantScopedCache, ...options }: Partial<Options> & { tenantScopedCache?: boolean } = {},
) {
	return createApplicationServices(env, invoke, {
		services: noServices,
		config: options.config ?? resolveApplicationServiceConfig(env, root, tenantScopedCache),
		logging: options.logging ?? createApplicationLogging(env),
		...options,
	});
}
