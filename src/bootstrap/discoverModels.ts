import { join } from 'node:path';

import { type AnyModelDefinition, assertDefinition } from '@getstrata/core/database/definitions';

import {
	importInfrastructure,
	type InfrastructureDiscoveryOptions,
	infrastructureFiles,
	infrastructureManifest,
} from './infrastructureDiscovery';

type DiscoverModelsOptions = InfrastructureDiscoveryOptions<AnyModelDefinition>;

/** Collect immutable definitions from trusted modules, using the shared discovery contract. */
async function discoverModels(options: DiscoverModelsOptions = {}): Promise<AnyModelDefinition[]> {
	const models = new Set<AnyModelDefinition>();

	const manifest = infrastructureManifest(options);

	const add = (value: AnyModelDefinition) => {
		assertDefinition(value, 'model');
		models.add(value);
	};

	if (manifest !== undefined) {
		manifest.forEach(add);
	} else {
		for (const file of await infrastructureFiles(
			options.directory ?? join(process.cwd(), 'src', 'models'),
			options.exclude,
		)) {
			const exports = await importInfrastructure(file);

			for (const value of Object.values(exports)) {
				if (
					value &&
					typeof value === 'object' &&
					Object.getOwnPropertyDescriptor(value, 'kind')?.value === 'model'
				) {
					assertDefinition(value, 'model');
					add(value);
				}
			}
		}
	}

	return [...models];
}

export type { DiscoverModelsOptions };
export { discoverModels };
