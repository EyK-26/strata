import type { PersistenceInvocation } from '#core/contracts/persistence';
import type { ServiceResolver } from '#core/contracts/token';

import { resolveApplicationServiceConfig } from '../../src/bootstrap/application/configure';
import { createApplicationLogging, openLogSink } from '../../src/bootstrap/application/logging';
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
	{
		workspaces = false,
		workspaceScoped = workspaces,
		...options
	}: Partial<Options> & { workspaceScoped?: boolean } = {},
) {
	return createApplicationServices(env, invoke, {
		services: noServices,
		workspaces,
		config: options.config ?? resolveApplicationServiceConfig(env, root, workspaceScoped),
		logging: options.logging ?? createApplicationLogging(env, openLogSink()),
		...options,
	});
}
