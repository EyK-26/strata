import { copyApplicationConfig } from '../config/configSnapshot';
import type {
	ApplicationConfig,
	ApplicationLogger,
	ProviderDefinition,
	RuntimeDefinition,
} from '../contracts/application';

import { declarationName, isConfigRecord } from './declarations';
import { compileServiceGraph, type ServiceGraph } from './serviceGraph';

type Definition = {
	config: ApplicationConfig;
	providers: readonly ProviderDefinition[];
	transports: readonly ProviderDefinition[];
	shutdownTimeoutMs: number;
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

function normalize(input: RuntimeDefinition): Definition {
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

			if (item.services !== undefined && !Array.isArray(item.services)) {
				throw new TypeError('Provider services must be an array.');
			}

			if (item.boot !== undefined && typeof item.boot !== 'function') {
				throw new TypeError('Provider boot must be a function.');
			}

			names.add(item.name);

			return Object.freeze({
				name: item.name,
				setup: item.setup,
				...(item.boot ? { boot: item.boot } : {}),
				services: Object.freeze([...(item.services ?? [])]),
			});
		});
	};

	const providers = copy(input.providers);

	const transports = copy(input.transports === undefined ? [] : input.transports);

	return {
		config: copied,
		providers: Object.freeze(providers),
		transports: Object.freeze(transports),
		shutdownTimeoutMs: timeout(input.shutdownTimeoutMs),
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
