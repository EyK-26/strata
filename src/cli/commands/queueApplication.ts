import {
	type AppDefinition,
	type ApplicationAuthServices,
	type BootstrapOptions,
	type CommandBootstrappedApp,
	defineApp,
	type WorkerBootstrappedApp,
} from '@getstrata/bootstrap/application';
import type { AppModule } from '@getstrata/bootstrap/contracts';
import { assertProductionSecrets } from '@getstrata/bootstrap/secretsGuard';
import { createServiceToken } from '@getstrata/core/contracts/token';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';

/** The reference CLI has no HTTP transport, so nothing ever asks it to authenticate. */
const REFERENCE_AUTH: ApplicationAuthServices = Object.freeze({
	metadata: () => {
		throw new Error('The reference queue CLI serves no HTTP requests.');
	},
	config: Object.freeze({
		signatureSecret: '',
		sessionCookie: Object.freeze({ cookieName: 'strata_reference_session', production: false }),
		passwordConfirmation: Object.freeze({
			secret: '',
			cookieName: 'strata_reference_confirmation',
			ttlSeconds: 300,
		}),
	}),
});

const REFERENCE_AUTH_TOKEN = createServiceToken<ApplicationAuthServices>('reference.auth');

/** The fixture database from DATABASE_URL; SQLite and other drivers are refused by name. */
function referenceDatabase(
	environment: Readonly<Record<string, string | undefined>>,
): DatabaseConnectionOptions {
	const url = environment.DATABASE_URL;

	if (!url) {
		throw new Error('Queue commands require DATABASE_URL.');
	}

	const driver = environment.DB_CONNECTION ?? 'pgsql';

	if (driver === 'sqlite' || /^sqlite:/i.test(url)) {
		throw new Error(
			'Queue commands no longer support SQLite; set DATABASE_URL to a postgres:// or postgresql:// URL.',
		);
	}

	if (!['pgsql', 'postgres', 'postgresql'].includes(driver)) {
		throw new Error('Unsupported queue database driver.');
	}

	return { driver: 'pgsql', url };
}

/**
 * The reference application's definition. It boots with `migrate: false` because the fixture
 * schema is migrated by `bun run cli migrate:fresh`, so its migrate step does nothing.
 */
function referenceQueueDefinition(
	environment: Readonly<Record<string, string | undefined>>,
	root: string,
	modules: readonly AppModule[],
): AppDefinition<ApplicationAuthServices> {
	return {
		root,
		tenancy: environment.TENANCY_DRIVER === 'rls' ? 'rls' : 'none',
		frontend: 'api',
		database: referenceDatabase,
		models: [],
		migrate: async () => {},
		outbox: { listeners: [] },
		auth: { token: REFERENCE_AUTH_TOKEN, create: () => REFERENCE_AUTH },
		// Modules are passed in; jobs are discovered from src/jobs as before; no durable listeners.
		discovery: { modules, listeners: [] },
	};
}

interface QueueBootOptions {
	readonly modules?: readonly AppModule[];
	readonly environment?: Readonly<Record<string, string | undefined>>;
	/** Where this boot's application log goes; standard output by default. */
	readonly logging?: BootstrapOptions['logging'];
}

/**
 * The reference application's queue and command boot, through the same `defineApp`
 * composition as a generated application. Its process entrypoint captures the environment
 * once; pool ownership belongs to this one application.
 */
function bootQueueApplication(
	withWorker: true,
	bootOptions?: QueueBootOptions,
): Promise<WorkerBootstrappedApp>;
function bootQueueApplication(
	withWorker?: false,
	bootOptions?: QueueBootOptions,
): Promise<CommandBootstrappedApp>;
function bootQueueApplication(
	withWorker?: boolean,
	bootOptions?: QueueBootOptions,
): Promise<WorkerBootstrappedApp | CommandBootstrappedApp>;
async function bootQueueApplication(
	withWorker = false,
	bootOptions: QueueBootOptions = {},
): Promise<WorkerBootstrappedApp | CommandBootstrappedApp> {
	const environment = Object.freeze({ ...(bootOptions.environment ?? process.env) });

	// Explicit keyring settings are validated in every environment, as before this boot.
	assertProductionSecrets(environment);

	const { bootstrapApp } = defineApp(
		referenceQueueDefinition(environment, process.cwd(), bootOptions.modules ?? []),
	);

	return bootstrapApp({
		environment,
		...(bootOptions.logging ? { logging: bootOptions.logging } : {}),
		migrate: false,
		mode: withWorker ? 'worker' : 'command',
	});
}

export { bootQueueApplication, referenceQueueDefinition };
