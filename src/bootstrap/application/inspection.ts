/** What `strata about` and the route commands read of an application that opens nothing. */

import { service, type ServiceDeclaration } from '#core/contracts/services';
import { eraseServiceToken, serviceTokenName } from '#core/contracts/token';
import { modelTable } from '#core/database/modelAuthoring';
import type { FrontendMode } from '#core/runtime/frontendMode';

import type { Declared } from './declare';

// Only declarations and resolved, non-sensitive settings go into the offline inventory.
// Never forward an environment, credential, policy object, model constructor or event payload.
export interface ApplicationInspection {
	readonly policies: readonly string[];
	readonly events: readonly string[];
	readonly models: readonly {
		name: string;
		table: string;
		primaryKey: string;
		columns: readonly string[];
	}[];
	readonly config: {
		readonly production: boolean;
		readonly frontend: FrontendMode;
		readonly workspaces: boolean;
		readonly cache: string;
		readonly queue: string;
		readonly mail: string;
		readonly storage: string;
		readonly logLevel: string;
		readonly port: number;
	};
}

/** The declarations of an application and its resolved settings. */
export function describeApplication({
	config,
	definition,
	durableListeners,
	env,
	frontendMode,
	listeners,
	models,
	policies,
	production,
	serviceConfig,
}: Declared): ApplicationInspection {
	return {
		config: {
			production,
			frontend: frontendMode,
			workspaces: definition.workspaces,
			cache: serviceConfig.cacheOptions.driver,
			queue: serviceConfig.retryPolicy.driver,
			mail: definition.mail ? 'custom' : env.MAIL_DRIVER === 'smtp' ? 'smtp' : 'log',
			storage: definition.storage ? 'custom' : serviceConfig.storageConfig.driver,
			logLevel: config.logLevel,
			port: config.port,
		},
		models: models.map((model) => {
			const { name: table, primaryKey, columns } = modelTable(model);

			return {
				name: String(Object.getOwnPropertyDescriptor(model, 'name')?.value),
				table,
				primaryKey,
				columns,
			};
		}),
		policies: [...policies.keys()].sort(),
		events: [
			...listeners.flatMap(({ services }) => services.map(({ token }) => serviceTokenName(token))),
			...durableListeners.map(({ event, name }) => `${event} -> ${name} (outbox)`),
		].sort(),
	};
}

/** The declaration an inspection registers: its token, without ever constructing the service. */
export function describedOnly(declaration: ServiceDeclaration): ServiceDeclaration {
	return declaration.kind === 'factory' || declaration.kind === 'resource'
		? service(eraseServiceToken(declaration.token), {
				lifetime: declaration.lifetime,
				create: () => ({}),
			})
		: declaration;
}
