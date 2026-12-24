import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { AppModule } from './contracts';
import {
	importInfrastructure,
	type InfrastructureDiscoveryOptions,
	infrastructureManifest,
	isSystemError,
} from './infrastructureDiscovery';
import { assertModuleDeclarations } from './moduleComposition';
import { isRouteSet } from './router/define';

type DiscoverModulesOptions = InfrastructureDiscoveryOptions<AppModule> & {
	readonly packages?: readonly AppModule[];
};

function validateModule(value: unknown, location: string): asserts value is AppModule {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(`Invalid application module at ${location}.`);
	}

	// Module exports are external data: read each field as `unknown` before checking it.
	const name = 'name' in value ? value.name : undefined;

	if (typeof name !== 'string' || !name.trim()) {
		throw new TypeError(`Invalid module name at ${location}.`);
	}

	const order = 'order' in value ? value.order : undefined;

	if (order !== undefined && (typeof order !== 'number' || !Number.isFinite(order))) {
		throw new TypeError(`Invalid module order at ${location}.`);
	}

	const routeSets = [
		['routes', 'routes' in value ? value.routes : undefined],
		['webRoutes', 'webRoutes' in value ? value.webRoutes : undefined],
	] as const;

	for (const [field, routes] of routeSets) {
		if (routes !== undefined && !isRouteSet(routes)) {
			throw new TypeError(`Invalid ${field} at ${location}: export what defineRoutes returns.`);
		}
	}

	const schedule = 'schedule' in value ? value.schedule : undefined;

	if (schedule !== undefined && typeof schedule !== 'function') {
		throw new TypeError(`Invalid schedule at ${location}.`);
	}

	const providers = 'providers' in value ? value.providers : undefined;

	if (providers !== undefined) {
		if (!Array.isArray(providers)) {
			throw new TypeError(`Invalid providers at ${location}.`);
		}

		for (const provider of providers) {
			if (
				!provider ||
				typeof provider.name !== 'string' ||
				!provider.name.trim() ||
				(provider.register !== undefined && typeof provider.register !== 'function') ||
				(provider.boot !== undefined && typeof provider.boot !== 'function')
			) {
				throw new TypeError(`Invalid provider at ${location}.`);
			}
		}
	}

	assertModuleDeclarations(value, location);
}

async function load(options: DiscoverModulesOptions): Promise<readonly AppModule[]> {
	const manifest = infrastructureManifest(options);

	const entries: Array<{ value: unknown; location: string }> = [];

	if (manifest !== undefined) {
		for (const [index, value] of manifest.entries()) {
			entries.push({ value, location: `module manifest[${index}]` });
		}
	} else {
		const directory = options.directory;

		if (!directory) {
			throw new Error('An explicit directory or manifest is required to discover modules.');
		}

		let folders: Dirent[];

		try {
			folders = await readdir(directory, { withFileTypes: true });
		} catch (error) {
			if (!isSystemError(error) || error.code !== 'ENOENT') {
				throw error;
			}

			folders = [];
		}
		const excluded = new Set(options.exclude ?? []);

		for (const folder of folders
			.filter((entry) => entry.isDirectory() && !excluded.has(entry.name))
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			const path = join(directory, folder.name);

			const files = await readdir(path, { withFileTypes: true });

			const candidates = files.filter(
				(file) => file.isFile() && /^index\.(ts|js|mts|mjs)$/.test(file.name),
			);

			if (candidates.length === 0) {
				continue;
			}

			const [candidate] = candidates;

			if (candidates.length !== 1 || candidate === undefined) {
				throw new Error(`Expected one module entrypoint at ${path}; found ${candidates.length}.`);
			}

			const file = join(path, candidate.name);

			const exports = await importInfrastructure(file);

			entries.push({ value: exports.default, location: file });
		}
	}

	for (const [index, value] of (options.packages ?? []).entries()) {
		entries.push({ value, location: `package module[${index}]` });
	}

	const names = new Map<string, string>();

	const modules: AppModule[] = [];

	for (const { value, location } of entries) {
		validateModule(value, location);
		const previous = names.get(value.name);

		if (previous) {
			throw new Error(
				`Duplicate module "${value.name}" at ${location}; first declared at ${previous}.`,
			);
		}

		names.set(value.name, location);
		modules.push(value);
	}

	// Stable source order resolves equal priorities without locale-dependent ordering.
	return Object.freeze(modules.sort((left, right) => (left.order ?? 100) - (right.order ?? 100)));
}

/** A discovery owner captures its source and owns its pending result, including retries. */
function createModuleDiscovery(options: DiscoverModulesOptions) {
	const manifest = infrastructureManifest(options);

	const source: DiscoverModulesOptions = Object.freeze({
		...options,
		packages: Object.freeze([...(infrastructureManifest({ manifest: options.packages }) ?? [])]),
		directory: options.directory === undefined ? undefined : resolve(options.directory),
		manifest: manifest === undefined ? undefined : Object.freeze([...manifest]),
		exclude: options.exclude === undefined ? undefined : Object.freeze([...options.exclude]),
	});

	let pending: Promise<readonly AppModule[]> | undefined;

	return Object.freeze({
		load(): Promise<readonly AppModule[]> {
			if (pending) {
				return pending;
			}

			const result = load(source).catch((error) => {
				if (pending === result) {
					pending = undefined;
				}

				throw error;
			});

			pending = result;

			return result;
		},
	});
}

/** One-shot discovery; applications retain the returned immutable module list. */
async function ensureModulesLoaded(options: DiscoverModulesOptions): Promise<readonly AppModule[]> {
	return createModuleDiscovery(options).load();
}

export type { DiscoverModulesOptions };
export { createModuleDiscovery, ensureModulesLoaded };
