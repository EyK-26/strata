/** The three applications acceptance checks generate, from a small one to an enterprise one. */
import { defaultLayers } from '../packages/create-strata/src/presets.ts';
import {
	type CorporateExtras,
	dockerLayerForNeeded,
	type StarterLayers,
} from '../packages/create-strata/src/types.ts';

type ExampleAppId = 'strata-hobby' | 'strata-team' | 'strata-enterprise';

function exampleApp(
	layers: Omit<StarterLayers, 'docker' | 'extras' | 'frontend'>,
	extras: Partial<CorporateExtras>,
): StarterLayers {
	const app = {
		...layers,
		frontend: 'react' as const,
		extras: { ...defaultLayers().extras, ...extras },
	};

	return { ...app, docker: dockerLayerForNeeded(app, true) };
}

export function exampleAppLayers(id: ExampleAppId): StarterLayers {
	if (id === 'strata-hobby') {
		return defaultLayers();
	}

	return id === 'strata-team'
		? exampleApp(
				{ auth: 'cookie', tenancy: 'none', cache: 'redis', queue: 'redis', mail: 'log' },
				{ metrics: true },
			)
		: exampleApp(
				{ auth: 'cookie-token', tenancy: 'rls', cache: 'redis', queue: 'redis', mail: 'smtp' },
				{ scim: true, metrics: true },
			);
}
