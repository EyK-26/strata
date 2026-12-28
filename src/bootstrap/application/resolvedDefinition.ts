/** One `defineApplication`, read and checked once; every boot, command and check starts from it. */

import { join, resolve } from 'node:path';

import { apiTokenScheme } from '#core/auth/guard';
import { composeEnvSchemas, type EnvSchema } from '#core/config/envSchema';
import type { FrontendMode } from '#core/runtime/frontendMode';
import type { PostgresRuntimeGrants } from '#core/tenant/enableTenantRls';
import { DEFAULT_TENANT } from '#core/tenant/requestTenant';
import { resolveTenant } from '#core/tenant/resolveTenant';

import { definedAccounts } from '../auth/definedAccounts';
import type { AppModule } from '../contracts';
import { snapshotRegistered } from '../discovery';
import { frameworkEnvSchema } from '../env';
import { composeIntegrations, type IntegrationSelection } from '../integrations/compose';
import { composeMigrationCommands } from '../migrationCommands';
import { defineRoutes } from '../router/define';
import type { DatabaseTenantResolver } from '../tenantResolution';

import { type ApplicationAccounts, NO_AUTH } from './accountServices';
import type { ApplicationInput } from './definition';
import type { ApplicationDriverFactories } from './drivers';
import { type ApplicationFiles, applicationFiles } from './files';

/** What the settings, the account services and the services of a boot read of its definition. */
export interface BootDefinition
	extends
		ApplicationDriverFactories,
		IntegrationSelection,
		Pick<ApplicationInput, 'name' | 'throttles'> {
	readonly root: string;
	readonly tenancy: 'none' | 'rls';
	readonly frontend: FrontendMode;
	readonly cache: NonNullable<ApplicationInput['cache']>;
	readonly accounts: ApplicationAccounts;
	/** Whether anyone can sign in: false without `auth`. */
	readonly signIn: boolean;
}

export interface ResolvedDefinition
	extends
		BootDefinition,
		Pick<
			ApplicationInput,
			'health' | 'language' | 'logging' | 'metrics' | 'notifications' | 'tenants'
		> {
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
	/** Reads a workspace by its id: the application's lookup, or the built-in one. */
	readonly resolveTenant: DatabaseTenantResolver;
	readonly files: ApplicationFiles;
	readonly migrations: ReturnType<typeof composeMigrationCommands>;
}

const NO_ROUTES = defineRoutes({});

/** Without workspaces no table lists them: workspace 1 is the only one. */
const resolveOnlyTenant: DatabaseTenantResolver = async (_database, id) =>
	id === DEFAULT_TENANT.id ? DEFAULT_TENANT : null;

/** `directory` holds the application's `src`. */
export function resolveDefinition(app: ApplicationInput, directory: string): ResolvedDefinition {
	const tenancy = app.tenancy ?? 'none';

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

	const integrations = composeIntegrations(app, tenancy);

	// The application's own declarations win over the integrations' tables.
	const runtimeGrants = Object.freeze({ ...integrations.runtimeGrants, ...app.runtimeGrants });

	return Object.freeze({
		name: app.name,
		root,
		schema,
		tenancy,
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
		tenants: app.tenants,
		integrations,
		runtimeGrants,
		resolveTenant: app.tenants?.resolve ?? (tenancy === 'rls' ? resolveTenant : resolveOnlyTenant),
		files: applicationFiles(root, snapshotRegistered(app.register ?? {}), accounts.models),
		migrations: composeMigrationCommands({
			directory: join(root, 'src/db/migrations'),
			tenancy,
			runtimeGrants,
		}),
	});
}
