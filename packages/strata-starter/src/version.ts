import manifest from '../package.json' with { type: 'json' };

/** The create-strata release that renders these templates; recorded in .strata/generator.json. */
const STARTER_VERSION: string = manifest.version;

/** The stable release at the start of a version or a caret or tilde range. */
function releaseOf(version: unknown): string | undefined {
	return typeof version === 'string'
		? /^[\^~]?(\d+\.\d+\.\d+)$/.exec(version.trim())?.[1]
		: undefined;
}

function majorOf(version: string): number {
	return Number(version.split('.')[0]);
}

export { majorOf, releaseOf, STARTER_VERSION };
