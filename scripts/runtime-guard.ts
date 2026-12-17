/** The message every Strata package entry throws when it is loaded outside Bun. */
export function unsupportedRuntimeMessage(packageName: string, bunRange: string): string {
	const range = bunRange.replace(/^>=\s*/, '>= ');

	return `${packageName} requires Bun ${range}. It does not run on Node.js or other runtimes; run it with bun.`;
}

/**
 * Statement placed first in every built file. Module bodies run dependencies first, so the first
 * Strata file a foreign runtime evaluates throws this, before any code reads `globalThis.Bun`.
 */
export function runtimeGuardBanner(packageName: string, bunRange: string): string {
	return `if (typeof globalThis.Bun === "undefined") throw new Error(${JSON.stringify(unsupportedRuntimeMessage(packageName, bunRange))});`;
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
