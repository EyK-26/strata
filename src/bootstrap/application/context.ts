import type { Application, ProviderScope, RuntimeDefinition } from '#core/contracts/application';
import type { AppDependencies } from '#core/contracts/di';
import { CACHE_TOKEN, STORAGE_TOKEN } from '#core/contracts/serviceTokens';
import type { createDeferredServices, ServiceResolver } from '#core/contracts/token';
import { type LogWriter, runWithLogger } from '#core/logging/logger';
import { createApplication } from '#core/runtime/application';

import { withApplicationModelScope } from '../modelInvocation';
import type { PersistenceInvocation } from '../persistenceContracts';
import { createPersistenceInvocation } from '../persistenceInvocation';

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
	readonly connection: string;
	readonly tenancy?: 'none' | 'rls';
	/** Attached once every service exists; its `services` is the application's one resolver. */
	readonly container: ReturnType<typeof createDeferredServices>;
	/** Runs when every service and provider is set up, before a transport starts. */
	readonly assemble?: (dependencies: AppDependencies, scope: ProviderScope) => Promise<void> | void;
	readonly onConstructed?: (
		handle: Readonly<{ application: Application; invoke: PersistenceInvocation }>,
	) => undefined;
}

/** No provider or pool effects occur until the single canonical application starts. */
export interface ApplicationContextHandle {
	readonly application: Application;
	readonly invoke: PersistenceInvocation;
	start(): Promise<InitializedAppContext>;
}

export function createApplicationContext(
	options: ApplicationContextOptions,
): ApplicationContextHandle {
	const { logger, container } = options;

	const invoke: PersistenceInvocation = (...args) =>
		runWithLogger(logger, () =>
			createPersistenceInvocation(application, options.connection)(...args),
		);

	// Infrastructure invocations stay unselected; the application and its context share this one.
	const invokeCommand = options.tenancy === 'none' ? withApplicationModelScope(invoke) : invoke;

	let dependencies!: AppDependencies;

	const application = createApplication({
		...options.definition,
		logger: options.definition.logger ?? logger,
		providers: [
			{
				name: 'bootstrap.services',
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

	options.onConstructed?.(Object.freeze({ application, invoke }));

	return Object.freeze({
		application,
		invoke: invokeCommand,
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
