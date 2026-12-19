import manifest from '../package.json' with { type: 'json' };

/** The create-strata release that renders these templates; recorded in .strata/generator.json. */
const STARTER_VERSION: string = manifest.version;

/** The major release of a version or `^`/`~` range, or undefined when it names none. */
function majorOf(version: string | undefined): number | undefined {
	const major = /^[\^~]?(\d+)\.\d+\.\d+/.exec(version?.trim() ?? '')?.[1];

	return major === undefined ? undefined : Number(major);
}

export { majorOf, STARTER_VERSION };
