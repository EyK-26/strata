/** Phase 5 of a boot: the application itself, its routes and the transports of its mode. */

import type { PersistenceInvocation } from '#core/contracts/persistence';
import { CORE_TRACING_RUNTIME_TOKEN } from '#core/contracts/serviceTokens';
import { createOwnedReadOnlyObservation } from '#core/database/ownedReadOnlyObservation';
import { DATABASE_POOL_METRICS_TOKEN } from '#core/database/tokens';
import type { LogWriter } from '#core/logging/logger';
import { QUEUE_JOB_REGISTRY_TOKEN } from '#core/queue/jobRegistry';

import type { AppRouteMap } from '../contracts';
import { createMetricsRoutes, type MetricsRoutesOptions } from '../metricsRoutes';
import { assertGrantedAbilities, assertNoSignInRoutes } from '../moduleComposition';
import { getRouteInventory } from '../routeCompiler';

import type { Assembled } from './buildServices';
import { APPLICATION_OWNER, createApplicationContext, type InitializedAppContext } from './context';
import { buildApplicationRoutes, createHttpAssembly } from './http';
import { APPLICATION_QUEUE_SERVICES } from './services';

export interface Started extends Assembled {
	readonly context: InitializedAppContext;
	readonly routes: AppRouteMap;
	readonly answering: ReturnType<typeof createHttpAssembly>['answering'];
	readonly modeAssembly: ReturnType<Assembled['assembleMode']>;
}

/**
 * Every request of an application with workspaces needs a workspace, and production starts without
 * one. The check only informs, so a database it cannot read is left to the readiness checks.
 */
async function warnWithoutWorkspace(operations: PersistenceInvocation, logger: LogWriter) {
	try {
		const workspaces = await operations(
			{ kind: 'command', actor: { kind: 'system', policy: 'http.workspaces' } },
			({ database }) => database.execute({ text: 'SELECT id FROM workspaces LIMIT 1', params: [] }),
		);

		if (!workspaces.length) {
			logger.warn(
				'This application has no workspace, so every request that needs one is refused. Create one with `bun strata workspace:create <slug>`.',
			);
		}
	} catch (error) {
		logger.debug('Could not look for a workspace at start.', { error });
	}
}

/** The collectors of `metrics`, over a read-only session of the login that reads everything. */
function metricsRoutes(
	{ accountMail, definition, operationsDatabase, serviceConfig, services }: Assembled,
	served: Pick<MetricsRoutesOptions, 'registry' | 'authorization'>,
) {
	const { queue, outbox, failedJobs } =
		typeof definition.metrics === 'object' ? definition.metrics : {};

	const { redisUrl, retryPolicy, runtime } = serviceConfig;

	const observe = () =>
		createOwnedReadOnlyObservation(services.resolve(APPLICATION_OWNER), operationsDatabase?.token);

	return createMetricsRoutes({
		...served,
		queue:
			queue && retryPolicy.driver === 'redis' && redisUrl
				? { redisUrl, queueKeys: runtime.queueKeys }
				: undefined,
		accountMail,
		databasePools: services.resolve(DATABASE_POOL_METRICS_TOKEN),
		tracing: services.has(CORE_TRACING_RUNTIME_TOKEN)
			? services.resolve(CORE_TRACING_RUNTIME_TOKEN)
			: undefined,
		...(failedJobs ? { failedJobs: { ...failedJobs, observeReadOnly: observe() } } : {}),
		...(outbox ? { outbox: { ...outbox, observeReadOnly: observe() } } : {}),
	});
}

/** Refuses a route that asks for what the accounts of the application cannot give. */
function assertRoutes({ auth, definition }: Assembled, routes: AppRouteMap): void {
	if (!definition.signIn) {
		assertNoSignInRoutes(getRouteInventory(routes));
	}

	if (auth.grantedAbilities) {
		assertGrantedAbilities(getRouteInventory(routes), auth.grantedAbilities, {
			tokens: auth.config.tokenEnabled,
		});
	}
}

export async function startApplication(assembled: Assembled): Promise<Started> {
	const { config, definition, inspecting, logger, modules, operationsDatabase, options, services } =
		assembled;

	const { accounts, frontend, integrations, root, routes } = definition;

	const http = createHttpAssembly({
		env: assembled.env,
		config,
		production: assembled.production,
		root,
		logger,
		responsePolicy: assembled.responsePolicy,
		renderJsonError: definition.http.renderError,
		serverOptions: options.server,
		// The integrations' routes, the account routes, then those of the modules and the application.
		buildRoutes: (dependencies, kernel) => [
			...integrations.routes(dependencies, kernel, assembled.env),
			...(accounts.routes?.(dependencies, { kernel, frontend, root }) ?? []),
			...buildApplicationRoutes(
				dependencies,
				[...modules, { name: 'application', routes: routes.api, webRoutes: routes.web }],
				{ kernel, frontend, inspecting },
			),
		],
		assertRoutes: (compiled) => assertRoutes(assembled, compiled),
		createMetrics: definition.metrics ? (served) => metricsRoutes(assembled, served) : undefined,
	});

	const queueServices = () => services.resolve(APPLICATION_QUEUE_SERVICES);

	const modeAssembly = assembled.assembleMode({
		logger,
		http,
		outboxToken: assembled.outbox,
		queueWorker: {
			queueServices: {
				assertStorageReady: () => queueServices().assertStorageReady(),
				recordFailure: (...args) => queueServices().recordFailure(...args),
				runAttempt: (...args) => queueServices().runAttempt(...args),
			},
			registry: () => services.resolve(QUEUE_JOB_REGISTRY_TOKEN),
			runtime: assembled.serviceConfig.runtime,
			retryPolicy: assembled.serviceConfig.retryPolicy,
			logger,
		},
	});

	const handle = createApplicationContext({
		logger,
		workspaces: definition.workspaces,
		operations: operationsDatabase?.token,
		container: assembled.container,
		assemble: http.assemble,
		definition: {
			config: { application: { url: config.appUrl, production: assembled.production } },
			shutdownTimeoutMs: config.shutdownTimeoutMs,
			postCommitTimeoutMs: config.postCommitTimeoutMs,
			...(options.testing?.services ? { overrides: options.testing.services } : {}),
			services: assembled.declarations,
			providers: options.providers ?? [],
			transports: [...(options.transports ?? []), ...modeAssembly.transports],
		},
	});

	options.onConstructed?.(handle.application);

	const context = await handle.start();

	const { operations } = assembled.persistence;

	// Only the operations login reads the workspaces; a server without it says nothing.
	if (assembled.mode === 'http' && operations) {
		await warnWithoutWorkspace(operations, logger);
	}

	return Object.freeze({
		...assembled,
		context,
		routes: http.routes,
		answering: http.answering,
		modeAssembly,
	});
}
