import { copyApplicationConfig } from '../config/configSnapshot';
import type {
	ApplicationConfig,
	ApplicationConfigValue,
	ApplicationDefinition,
	ApplicationLogger,
	ProviderDefinition,
} from '../contracts/application';

import { compileServiceGraph, type ServiceGraph } from './serviceGraph';

type Definition = {
	config: ApplicationConfig;
	providers: readonly ProviderDefinition[];
	transports: readonly ProviderDefinition[];
	shutdownTimeoutMs: number;
	startupCleanupTimeoutMs: number;
	postCommitTimeoutMs: number;
	logger: ApplicationLogger;
	services: ServiceGraph;
};

const consoleLogger: ApplicationLogger = Object.freeze({
	warn: (message: string, context: Readonly<Record<string, string>>) =>
		console.warn(message, context),
});

function logger(value: ApplicationLogger | undefined): ApplicationLogger {
	if (value === undefined) {
		return consoleLogger;
	}

	if (typeof value?.warn !== 'function') {
		throw new TypeError('Application logger must provide a warn function.');
	}

	return value;
}

function timeout(value: number | undefined, purpose = 'Application cleanup'): number {
	const result = value === undefined ? 30_000 : value;

	if (!Number.isSafeInteger(result) || result <= 0 || result > 2_147_483_647) {
		throw new RangeError(`${purpose} timeout must be an integer between 1 and 2147483647.`);
	}

	return result;
}

function declarationName(value: unknown): asserts value is string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new TypeError('Provider and resource names must be nonempty strings.');
	}
}

/** The only non-array object member of the plain-data union is the config record itself. */
function isConfigRecord(value: ApplicationConfigValue): value is ApplicationConfig {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalize(input: ApplicationDefinition): Definition {
	// Typed as unknown: untyped callers may pass anything, so the shape is checked below.
	const config: unknown = input.config === undefined ? {} : input.config;

	const copied = copyApplicationConfig(config);

	if (!isConfigRecord(copied)) {
		throw new TypeError('Application config must be a plain object.');
	}

	const names = new Set<string>();

	const copy = (items: readonly ProviderDefinition[]): ProviderDefinition[] => {
		if (!Array.isArray(items)) {
			throw new TypeError('Application providers must be an array.');
		}

		return items.map((item) => {
			declarationName(item.name);

			if (names.has(item.name)) {
				throw new Error(`Duplicate provider name: ${item.name}.`);
			}

			if (typeof item.setup !== 'function') {
				throw new TypeError('Provider setup must be a function.');
			}

			if (item.requires !== undefined && !Array.isArray(item.requires)) {
				throw new TypeError('Provider dependencies must be an array.');
			}

			if (item.services !== undefined && !Array.isArray(item.services)) {
				throw new TypeError('Provider services must be an array.');
			}

			if (item.boot !== undefined && typeof item.boot !== 'function') {
				throw new TypeError('Provider boot must be a function.');
			}

			const requires = [...(item.requires ?? [])];

			for (const dependency of requires) {
				declarationName(dependency);
			}

			names.add(item.name);

			return Object.freeze({
				name: item.name,
				setup: item.setup,
				...(item.boot ? { boot: item.boot } : {}),
				services: Object.freeze([...(item.services ?? [])]),
				requires: Object.freeze(requires),
			});
		});
	};

	const providers = copy(input.providers);

	const transports = copy(input.transports === undefined ? [] : input.transports);

	const transportNames = new Set(transports.map((item) => item.name));

	for (const item of [...providers, ...transports]) {
		for (const dependency of item.requires ?? []) {
			if (!names.has(dependency)) {
				throw new Error(`Missing provider dependency: ${dependency}.`);
			}

			if (!transportNames.has(item.name) && transportNames.has(dependency)) {
				throw new Error('Providers cannot depend on transports that start after them.');
			}
		}
	}

	const complete = new Set<string>();

	const order = (items: ProviderDefinition[]): readonly ProviderDefinition[] => {
		const remaining = [...items];

		const result: ProviderDefinition[] = [];

		while (remaining.length > 0) {
			const item = remaining.find((candidate) =>
				(candidate.requires ?? []).every((dependency) => complete.has(dependency)),
			);

			if (item === undefined) {
				throw new Error('Application provider dependency cycle.');
			}

			remaining.splice(remaining.indexOf(item), 1);

			complete.add(item.name);
			result.push(item);
		}

		return Object.freeze(result);
	};

	const orderedProviders = order(providers);

	const orderedTransports = order(transports);

	return {
		config: copied,
		providers: orderedProviders,
		transports: orderedTransports,
		shutdownTimeoutMs: timeout(input.shutdownTimeoutMs),
		startupCleanupTimeoutMs: timeout(input.startupCleanupTimeoutMs),
		postCommitTimeoutMs: timeout(input.postCommitTimeoutMs, 'Post-commit observer'),
		logger: logger(input.logger),
		services: compileServiceGraph(
			[
				...(input.services ?? []),
				...providers.flatMap((item) => item.services ?? []),
				...transports.flatMap((item) => item.services ?? []),
			],
			input.overrides,
		),
	};
}

export { normalize };
export type { Definition };
