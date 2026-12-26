/** The message every Strata package entry throws when it is loaded outside Bun. */
export function unsupportedRuntimeMessage(packageName: string, bunRange: string): string {
	const range = bunRange.replace(/^>=\s*/, '>= ');

	return `${packageName} requires Bun ${range}. It does not run on Node.js or other runtimes; run it with bun.`;
}

/** The minimum of an `engines.bun` range, which `verify:versions` keeps a bare `>=` minimum. */
export function bunMinimum(bunRange: string): string {
	const minimum = /^>=\s*(\d+\.\d+\.\d+)$/.exec(bunRange.trim())?.[1];

	if (!minimum) {
		throw new TypeError(`engines.bun must be a ">=" minimum, got "${bunRange}".`);
	}

	return minimum;
}

function outdatedBunParts(packageName: string, bunRange: string): [string, string] {
	return [
		`${packageName} requires Bun >= ${bunMinimum(bunRange)}, but this is Bun `,
		'. Run bun upgrade.',
	];
}

/** The message every Strata package entry throws when a Bun older than its minimum loads it. */
export function outdatedBunMessage(packageName: string, bunRange: string, version: string): string {
	const [before, after] = outdatedBunParts(packageName, bunRange);

	return `${before}${version}${after}`;
}

/**
 * Statements placed first in every built file. Module bodies run dependencies first, so the first
 * Strata file a foreign runtime, or a Bun older than the engines minimum, evaluates throws, before
 * any other code reads `globalThis.Bun`. `semver.order` rather than `satisfies`, so a canary build
 * of a later release (a prerelease version) is accepted.
 */
export function runtimeGuardBanner(packageName: string, bunRange: string): string {
	const minimum = bunMinimum(bunRange);

	const [before, after] = outdatedBunParts(packageName, bunRange);

	return [
		`if (typeof globalThis.Bun === "undefined") throw new Error(${JSON.stringify(unsupportedRuntimeMessage(packageName, bunRange))});`,
		`if (globalThis.Bun.semver.order(globalThis.Bun.version, ${JSON.stringify(minimum)}) < 0) throw new Error(${JSON.stringify(before)} + globalThis.Bun.version + ${JSON.stringify(after)});`,
	].join('\n');
}

/**
 * The same refusals for a command: one line and exit 1, with no source excerpt or stack. It only
 * comes first where the file has no static import.
 */
export function runtimeExitBanner(packageName: string, bunRange: string): string {
	return runtimeGuardBanner(packageName, bunRange).replace(
		/throw new Error\((.*)\);$/gm,
		'{ console.error($1); process.exit(1); }',
	);
}

/** Read a package manifest's name and Bun engine range. */
export async function packageRuntime(
	packageDirectory: string,
): Promise<{ name: string; bun: string }> {
	const manifest = (await Bun.file(`${packageDirectory}/package.json`).json()) as {
		name?: unknown;
		engines?: { bun?: unknown };
	};

	if (typeof manifest.name !== 'string' || typeof manifest.engines?.bun !== 'string') {
		throw new TypeError(`${packageDirectory}/package.json needs a name and engines.bun.`);
	}

	return { name: manifest.name, bun: manifest.engines.bun };
}
