/** The three applications acceptance checks generate, from a small one to an enterprise one. */
import type { Flags } from '../packages/create-strata/src/flags.ts';

type ExampleAppId = 'strata-hobby' | 'strata-team' | 'strata-enterprise';

const EXAMPLE_APPS: Readonly<Record<ExampleAppId, Flags>> = {
	'strata-hobby': {},
	'strata-team': { cache: 'redis', queue: 'redis', metrics: true },
	'strata-enterprise': {
		'api-tokens': true,
		workspaces: true,
		cache: 'redis',
		queue: 'redis',
		mail: 'smtp',
		scim: true,
		metrics: true,
	},
};

export function exampleAppFlags(id: ExampleAppId): Flags {
	return { ...EXAMPLE_APPS[id] };
}
