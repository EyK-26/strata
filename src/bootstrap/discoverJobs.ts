import { join, resolve } from 'node:path';

import type { ServiceContainerLike } from '@getstrata/core/contracts/container';
import { Job, type JobFactory } from '@getstrata/core/queue';
import type { JobRegistry } from '@getstrata/core/queue/jobRegistry';

import {
	importInfrastructure,
	type InfrastructureDiscoveryOptions,
	infrastructureFiles,
	infrastructureManifest,
} from './infrastructureDiscovery';

/** A job class; each attempt constructs it with the application's read-only services. */
type DiscoveredJobClass = (new (services: ServiceContainerLike) => Job) & { jobName: string };

type JobManifestEntry = DiscoveredJobClass | { name: string; create: JobFactory };

type DiscoverJobsOptions = InfrastructureDiscoveryOptions<JobManifestEntry>;

import { jobDiscoveryState as state } from '#strata-job-discovery';

function validateClass(value: unknown, location: string): asserts value is DiscoveredJobClass {
	if (
		typeof value !== 'function' ||
		!('jobName' in value) ||
		typeof value.jobName !== 'string' ||
		!value.jobName.trim() ||
		(!(value.prototype instanceof Job) && typeof value.prototype?.handle !== 'function')
	) {
		throw new TypeError(
			`Invalid job at ${location}: expected a class with nonempty static jobName and handle().`,
		);
	}
}

async function load(
	registry: JobRegistry,
	options: DiscoverJobsOptions,
	current: () => boolean,
): Promise<string[]> {
	const jobs = new Map<string, { identity: unknown; create: JobFactory; location: string }>();

	const manifest = infrastructureManifest(options);

	const add = (name: string, identity: unknown, create: JobFactory, location: string) => {
		const previous = jobs.get(name);

		if (previous && previous.identity !== identity) {
			throw new Error(
				`Duplicate job "${name}" at ${location}; first declared at ${previous.location}.`,
			);
		}

		if (!previous) {
			jobs.set(name, { identity, create, location });
		}
	};

	if (manifest !== undefined) {
		for (const [index, entry] of manifest.entries()) {
			const location = `job manifest[${index}]`;

			if (typeof entry === 'function') {
				validateClass(entry, location);
				add(entry.jobName, entry, (services) => new entry(services), location);
			} else {
				if (
					!entry ||
					typeof entry.name !== 'string' ||
					!entry.name.trim() ||
					typeof entry.create !== 'function'
				) {
					throw new TypeError(`Invalid job factory at ${location}.`);
				}

				add(entry.name, entry.create, entry.create, location);
			}
		}
	} else {
		for (const file of await infrastructureFiles(
			options.directory ?? join(process.cwd(), 'src', 'jobs'),
			options.exclude,
		)) {
			const exports = await importInfrastructure(file);

			// Bun's existing CommonJS {default: class} shape remains supported.
			const defaultValue = exports.default;

			const legacy =
				defaultValue && typeof defaultValue === 'object' && 'default' in defaultValue
					? defaultValue.default
					: defaultValue;

			if (legacy !== undefined) {
				validateClass(legacy, `${file}:default`);
			}

			let found = false;

			for (const [name, value] of Object.entries({
				...exports,
				...(legacy === undefined ? {} : { default: legacy }),
			})) {
				if (name !== 'default' && !(typeof value === 'function' && 'jobName' in value)) {
					continue;
				}

				validateClass(value, `${file}:${name}`);
				found = true;
				add(value.jobName, value, (services) => new value(services), `${file}:${name}`);
			}

			if (!found) {
				throw new TypeError(`No job exports at ${file}; exclude helper modules explicitly.`);
			}
		}
	}

	// Validate the complete batch before publishing. Explicit application factories take precedence.
	if (!current()) {
		return [...jobs.keys()];
	}

	const registered = state(registry).registered;

	for (const [name, entry] of jobs) {
		const previous = registered.get(name);

		if (previous && previous.identity !== entry.identity) {
			throw new Error(
				`Duplicate discovered job "${name}" at ${entry.location}; first declared at ${previous.location}.`,
			);
		}
	}

	const existing = new Set(registry.names());

	for (const [name, entry] of jobs) {
		if (!existing.has(name)) {
			registry.register(name, entry.create);
			registered.set(name, entry);
		}
	}

	return [...jobs.keys()];
}

function discoverJobs(registry: JobRegistry, options: DiscoverJobsOptions = {}): Promise<string[]> {
	const cache = state(registry).loads;

	const key =
		options.manifest ??
		JSON.stringify([
			resolve(options.directory ?? join(process.cwd(), 'src', 'jobs')),
			[...(options.exclude ?? [])].sort(),
		]);

	const existing = cache.get(key);

	if (existing) {
		return existing;
	}

	const pending = load(registry, options, () => state(registry).loads === cache).catch((error) => {
		if (cache.get(key) === pending) {
			cache.delete(key);
		}

		throw error;
	});

	cache.set(key, pending);

	return pending;
}

export type { DiscoveredJobClass, DiscoverJobsOptions, JobManifestEntry };
export { discoverJobs };
