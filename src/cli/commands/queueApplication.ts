import type {
	ApplicationAuthServices,
	CommandBootstrappedApp,
	WorkerBootstrappedApp,
} from '@getstrata/bootstrap/application';
import type { AppModule } from '@getstrata/bootstrap/contracts';
import { assertProductionSecrets } from '@getstrata/bootstrap/secretsGuard';
import { createServiceToken } from '@getstrata/core/contracts/token';
import type { DatabaseConnectionOptions } from '@getstrata/core/database/session';

import {
	type AppDefinition,
	type BootstrapOptions,
	composeDefinition,
} from '../../bootstrap/application/compose';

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

/** The fixture database from DATABASE_URL, which must be a PostgreSQL URL. */
function referenceDatabase(
	environment: Readonly<Record<string, string | undefined>>,
): DatabaseConnectionOptions {
	const url = environment.DATABASE_URL;

	if (!url) {
		throw new Error('Queue commands require DATABASE_URL.');
	}

	if (!/^postgres(?:ql)?:\/\//i.test(url.trim())) {
		throw new Error(
			'Queue commands require DATABASE_URL to be a postgres:// or postgresql:// URL.',
		);
	}

	return { url };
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
		migrate: async () => {},
		auth: { token: REFERENCE_AUTH_TOKEN, create: () => REFERENCE_AUTH },
		// Modules are passed in and jobs are discovered from src/jobs; nothing else is the queue's.
		register: { modules, models: [], policies: [], listeners: [], providers: [] },
	};
}

interface QueueBootOptions {
	readonly modules?: readonly AppModule[];
	readonly environment?: Readonly<Record<string, string | undefined>>;
	/** Where this boot's application log goes; standard output by default. */
	readonly logging?: BootstrapOptions['logging'];
}

/**
 * The reference application's queue and command boot, through the same `defineApplication`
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

	// Explicit keyring settings are validated in every environment, before this boot.
	assertProductionSecrets(environment);

	const { boot } = composeDefinition(
		referenceQueueDefinition(environment, process.cwd(), bootOptions.modules ?? []),
	);

	return boot({
		environment,
		...(bootOptions.logging ? { logging: bootOptions.logging } : {}),
		migrate: false,
		mode: withWorker ? 'worker' : 'command',
	});
}

export { bootQueueApplication, referenceQueueDefinition };
