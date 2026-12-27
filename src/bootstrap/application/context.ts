import type { Application, ProviderScope, RuntimeDefinition } from '#core/contracts/application';
import type { AppDependencies } from '#core/contracts/di';
import { CACHE_TOKEN, STORAGE_TOKEN } from '#core/contracts/serviceTokens';
import { service } from '#core/contracts/services';
import {
	type createDeferredServices,
	createServiceToken,
	type ServiceResolver,
	type ServiceToken,
} from '#core/contracts/token';
import type { DatabaseSession } from '#core/database/session';
import { type LogWriter, runWithLogger } from '#core/logging/logger';
import { createApplication } from '#core/runtime/application';

import { withApplicationModelScope } from '../modelInvocation';
import { APPLICATION_INVOKE } from '../moduleServices';
import type { PersistenceInvocation } from '../persistenceContracts';
import { createPersistenceInvocation } from '../persistenceInvocation';

import { FRAMEWORK_INVOKE, OPERATIONS_INVOKE } from './persistence';

/** The application that owns these services, for what reports on it. */
export const APPLICATION_OWNER = createServiceToken<Application>('application.owner');

export type InitializedAppContext = {
	/** The application's services, by token. */
	readonly container: ServiceResolver;
	readonly dependencies: AppDependencies;
	readonly application: Application;
	readonly invoke: PersistenceInvocation;
	dispose(): Promise<void>;
};

export interface ApplicationContextOptions {
	readonly definition: RuntimeDefinition;
	readonly logger: LogWriter;
	readonly tenancy?: 'none' | 'rls';
	/** The session of the operations connection, in an application that has one. */
	readonly operations?: ServiceToken<DatabaseSession>;
	/** Attached once every service exists; its `services` is the application's one resolver. */
	readonly container: ReturnType<typeof createDeferredServices>;
	/** Runs when every service and provider is set up, before a transport starts. */
	readonly assemble?: (dependencies: AppDependencies, scope: ProviderScope) => Promise<void> | void;
}

/** No provider or pool effects occur until the single canonical application starts. */
export interface ApplicationContextHandle {
	readonly application: Application;
	start(): Promise<InitializedAppContext>;
}

export function createApplicationContext(
	options: ApplicationContextOptions,
): ApplicationContextHandle {
	const { logger, container } = options;

	const invoke: PersistenceInvocation = (...args) =>
		runWithLogger(logger, () => createPersistenceInvocation(application)(...args));

	// Infrastructure invocations stay unselected; the application and its context share this one.
	const invokeCommand = options.tenancy === 'none' ? withApplicationModelScope(invoke) : invoke;

	const { operations } = options;

	let dependencies!: AppDependencies;

	const application = createApplication({
		...options.definition,
		logger: options.definition.logger ?? logger,
		providers: [
			{
				name: 'bootstrap.services',
				services: [
					service(APPLICATION_OWNER, { create: () => application }),
					service(APPLICATION_INVOKE, { create: () => invokeCommand }),
					service(FRAMEWORK_INVOKE, { create: () => invoke }),
					...(operations
						? [
								service(OPERATIONS_INVOKE, {
									create: () => createPersistenceInvocation(application, operations),
								}),
							]
						: []),
				],
				setup(scope) {
					container.attach(scope.services);
					dependencies = Object.freeze({
						container: container.services,
						invoke,
						cache: scope.resolve(CACHE_TOKEN),
						storage: scope.resolve(STORAGE_TOKEN),
					});
				},
			},
			...options.definition.providers,
			{
				name: 'bootstrap.assembly',
				setup() {},
				boot: (scope) =>
					runWithLogger(logger, async () => await options.assemble?.(dependencies, scope)),
			},
		],
	});

	return Object.freeze({
		application,
		async start() {
			await application.start();

			return Object.freeze({
				container: container.services,
				dependencies,
				application,
				invoke: invokeCommand,
				dispose: async () => {
					const result = await application.stop();

					if (!result.successful) {
						throw new Error('Application shutdown is incomplete.');
					}
				},
			});
		},
	});
}
