import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

interface InfrastructureDiscoveryOptions<T = never> {
	readonly directory?: string;
	/** Explicit entries, including an empty list, disable filesystem discovery. */
	readonly manifest?: readonly T[];
	/** Relative paths or basenames; exclusions apply before importing. */
	readonly exclude?: readonly string[];
}

/** All discoverers give an explicit list precedence over the filesystem, including []. */
function infrastructureManifest<T>(
	options: InfrastructureDiscoveryOptions<T>,
): readonly T[] | undefined {
	if (options.manifest !== undefined && !Array.isArray(options.manifest)) {
		throw new TypeError('Discovery manifest must be an array.');
	}

	const manifest = options.manifest;

	if (manifest !== undefined) {
		for (let index = 0; index < manifest.length; index++) {
			const entry = Object.getOwnPropertyDescriptor(manifest, String(index));

			if (!entry || !('value' in entry)) {
				throw new TypeError('Discovery manifests must be dense data arrays.');
			}
		}
	}

	return manifest;
}

/** Any thrown object may carry Node's system-error fields; reading them proves nothing else. */
function isSystemError(error: unknown): error is Readonly<{ code?: unknown; path?: unknown }> {
	return typeof error === 'object' && error !== null;
}

async function infrastructureFiles(
	directory: string,
	exclude: readonly string[] = [],
): Promise<string[]> {
	const excluded = new Set([
		'index.ts',
		'index.js',
		'index.mts',
		'index.mjs',
		'register.ts',
		'register.js',
		'register.mts',
		'register.mjs',
		...exclude,
	]);

	const files: string[] = [];

	async function visit(path: string): Promise<void> {
		const entries = await readdir(path, { withFileTypes: true });

		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const file = join(path, entry.name);

			const key = relative(directory, file).replaceAll('\\', '/');

			if (excluded.has(entry.name) || excluded.has(key)) {
				continue;
			}

			if (entry.isDirectory()) {
				await visit(file);
			} else if (
				entry.isFile() &&
				/\.(ts|js|mts|mjs)$/.test(entry.name) &&
				!/\.(d|test|spec)\.[cm]?[jt]s$/.test(entry.name)
			) {
				files.push(file);
			}
		}
	}

	try {
		await visit(directory);
	} catch (error) {
		if (!isSystemError(error) || error.code !== 'ENOENT') {
			throw error;
		}

		// Only an absent root is optional; a disappearing nested file is a startup failure.
		if (error.path !== directory) {
			throw error;
		}
	}

	return files;
}

async function importInfrastructure(file: string): Promise<Record<string, unknown>> {
	try {
		return await import(pathToFileURL(file).href);
	} catch (error) {
		throw new Error(`Cannot load infrastructure module ${file}`, { cause: error });
	}
}

export type { InfrastructureDiscoveryOptions };
export { importInfrastructure, infrastructureFiles, infrastructureManifest, isSystemError };
