/** One `defineApplication`, read and checked once; every boot, command and check starts from it. */

import { join, resolve } from 'node:path';

import { apiTokenScheme } from '#core/auth/guard';
import { composeEnvSchemas, type EnvSchema } from '#core/config/envSchema';
import type { FrontendMode } from '#core/runtime/frontendMode';
import type { PostgresRuntimeGrants } from '#core/workspace/enableWorkspaceRls';
import { DEFAULT_WORKSPACE } from '#core/workspace/requestWorkspace';
import { resolveWorkspace } from '#core/workspace/resolveWorkspace';

import { definedAccounts } from '../auth/definedAccounts';
import type { AppModule } from '../contracts';
import { snapshotRegistered } from '../discovery';
import { frameworkEnvSchema } from '../env';
import { composeIntegrations, type IntegrationSelection } from '../integrations/compose';
import { composeMigrationCommands } from '../migrationCommands';
import { defineRoutes } from '../router/define';
import type { DatabaseWorkspaceResolver } from '../workspaceResolution';

import { type ApplicationAccounts, NO_AUTH } from './accountServices';
import type { ApplicationInput, ApplicationWorkspaces } from './definition';
import type { ApplicationDriverFactories } from './drivers';
import { type ApplicationFiles, applicationFiles } from './files';

/** What the settings, the account services and the services of a boot read of its definition. */
export interface BootDefinition
	extends
		ApplicationDriverFactories,
		IntegrationSelection,
		Pick<ApplicationInput, 'name' | 'throttles'> {
	readonly root: string;
	readonly workspaces: boolean;
	readonly frontend: FrontendMode;
	readonly cache: NonNullable<ApplicationInput['cache']>;
	readonly accounts: ApplicationAccounts;
	/** Whether anyone can sign in: false without `auth`. */
	readonly signIn: boolean;
}

export interface ResolvedDefinition
	extends
		BootDefinition,
		Pick<ApplicationInput, 'health' | 'language' | 'logging' | 'metrics' | 'notifications'> {
	/** The framework's settings and the application's own. */
	readonly schema: EnvSchema;
	readonly http: NonNullable<ApplicationInput['http']>;
	readonly outbox: NonNullable<ApplicationInput['outbox']>;
	readonly routes: {
		readonly api: NonNullable<AppModule['routes']>;
		readonly web: NonNullable<AppModule['webRoutes']>;
	};
	readonly integrations: ReturnType<typeof composeIntegrations>;
	readonly runtimeGrants: PostgresRuntimeGrants;
	/** How a request's workspace is found; empty without workspaces. */
	readonly workspaceOptions: ApplicationWorkspaces;
	/** Reads a workspace by its id: the application's lookup, or the built-in one. */
	readonly resolveWorkspace: DatabaseWorkspaceResolver;
	readonly files: ApplicationFiles;
	readonly migrations: ReturnType<typeof composeMigrationCommands>;
}

const NO_ROUTES = defineRoutes({});

/** Without workspaces no table lists them: workspace 1 is the only one. */
const resolveOnlyWorkspace: DatabaseWorkspaceResolver = async (_database, id) =>
	id === DEFAULT_WORKSPACE.id ? DEFAULT_WORKSPACE : null;

/** `directory` holds the application's `src`. */
export function resolveDefinition(app: ApplicationInput, directory: string): ResolvedDefinition {
	const workspaces = Boolean(app.workspaces);

	const workspaceOptions: ApplicationWorkspaces = Object.freeze({
		...(typeof app.workspaces === 'object' ? app.workspaces : {}),
	});

	const http = Object.freeze({ ...app.http });

	for (const hook of ['beforeAuthentication', 'renderError'] as const) {
		if (http[hook] !== undefined && typeof http[hook] !== 'function') {
			throw new TypeError(`The HTTP ${hook} extension must be a function.`);
		}
	}

	const schema = composeEnvSchemas(
		frameworkEnvSchema,
		structuredClone(app.environmentSchema ?? {}),
	);

	const root = resolve(directory);

	const accounts: ApplicationAccounts = definedAccounts(app) ?? NO_AUTH;

	const integrations = composeIntegrations(app, workspaces);

	// The application's own declarations win over the integrations' tables.
	const runtimeGrants = Object.freeze({ ...integrations.runtimeGrants, ...app.runtimeGrants });

	return Object.freeze({
		name: app.name,
		root,
		schema,
		workspaces,
		frontend: app.frontend ?? 'api',
		mail: app.mail,
		storage: app.storage,
		billing: app.billing,
		webhooks: app.webhooks,
		cache: Object.freeze({ ...app.cache }),
		throttles: app.throttles,
		accounts: Object.freeze({
			...accounts,
			apiTokenScheme: apiTokenScheme(accounts.apiTokenScheme),
		}),
		signIn: accounts !== NO_AUTH,
		health: app.health,
		http,
		language: app.language,
		logging: app.logging,
		metrics: app.metrics,
		notifications: app.notifications,
		outbox: Object.freeze({ ...app.outbox }),
		routes: { api: app.routes?.api ?? NO_ROUTES, web: app.routes?.web ?? NO_ROUTES },
		workspaceOptions,
		integrations,
		runtimeGrants,
		resolveWorkspace:
			workspaceOptions.resolve ?? (workspaces ? resolveWorkspace : resolveOnlyWorkspace),
		files: applicationFiles(root, snapshotRegistered(app.register ?? {}), accounts.models),
		migrations: composeMigrationCommands({
			directory: join(root, 'src/db/migrations'),
			workspaces,
			runtimeGrants,
		}),
	});
}
