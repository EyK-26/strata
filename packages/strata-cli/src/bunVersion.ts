import packageJson from '../package.json' with { type: 'json' };

/**
 * The refusal for a Bun older than the CLI's `engines.bun` minimum, or undefined when the
 * version is supported. It matches the guard built into `@getstrata/core` and
 * `@getstrata/bootstrap`. `semver.order` rather than `satisfies`, so a canary build of a later
 * release (a prerelease version) is accepted.
 */
export function outdatedBunRefusal(
	version: string,
	range: string = packageJson.engines.bun,
): string | undefined {
	const minimum = range.replace(/^>=\s*/, '');

	return Bun.semver.order(version, minimum) < 0
		? `${packageJson.name} requires Bun >= ${minimum}, but this is Bun ${version}. Run bun upgrade.`
		: undefined;
}
