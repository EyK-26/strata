import {
	applyFlagOverrides,
	layersFromFlags,
	parseCreateStrataArgs,
	type ParsedFlags,
} from '../../packages/strata-starter/src/parseArgs.ts';
import { defaultLayers } from '../../packages/strata-starter/src/presets.ts';
import { AUTH_STACKS, type AuthStack } from '../../packages/strata-starter/src/types.ts';

interface FixtureFlags extends ParsedFlags {
	fixtureAuth?: AuthStack;
}

/** Exercise individual guard renderers independently of the public app choices. */
function parseFixtureArgs(args: string[]): FixtureFlags {
	const options: string[] = [];

	let fixtureAuth: AuthStack | undefined;

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];

		if (!arg) {
			continue;
		}

		if (arg !== '--auth' && !arg.startsWith('--auth=')) {
			options.push(arg);
			continue;
		}

		const value = arg === '--auth' ? args[index + 1] : arg.slice('--auth='.length);

		if (arg === '--auth') {
			index += 1;
		}

		fixtureAuth = AUTH_STACKS.find((stack) => stack === value);

		if (!fixtureAuth) {
			throw new Error(`Invalid fixture auth: ${value}`);
		}
	}

	return { ...parseCreateStrataArgs(options), fixtureAuth };
}

function fixtureLayers(flags: FixtureFlags) {
	if (!flags.fixtureAuth) {
		return layersFromFlags(flags);
	}

	const layers = defaultLayers();

	layers.frontend = flags.frontend ?? layers.frontend;
	layers.auth = flags.fixtureAuth;

	return applyFlagOverrides(layers, flags);
}

/** A registry run must exercise the requested credential, never substitute a different one. */
function publishedStarterArgs(args: string[], version: string): string[] {
	if (Number(version.split('.')[0]) < 7) {
		return ['--database=postgres', ...args];
	}

	const { frontend, auth } = fixtureLayers(parseFixtureArgs(args));

	const options = args.filter(
		(arg, index) => arg !== '--auth' && !arg.startsWith('--auth=') && args[index - 1] !== '--auth',
	);

	if (auth === 'cookie-token') {
		options.push('--api-tokens');
	}

	const selected = layersFromFlags(parseCreateStrataArgs(options));

	if (selected.auth !== auth) {
		throw new Error(`The published starter does not offer ${frontend}/${auth}.`);
	}

	return options;
}

export { fixtureLayers, parseFixtureArgs, publishedStarterArgs };
