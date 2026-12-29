import { expect, spyOn, test } from 'bun:test';

import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import type { RuntimeDefinition } from '#core/contracts/application';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '#core/contracts/executionOwnership';
import {
	CACHE_TOKEN,
	CORE_HTTP_METRICS_TOKEN,
	LOGGER_TOKEN,
	STORAGE_TOKEN,
} from '#core/contracts/serviceTokens';
import { resourceService, valueService } from '#core/contracts/services';
import { createDeferredServices, createServiceToken } from '#core/contracts/token';
import { appLogger, type LogContext, type LogWriter } from '#core/logging/logger';
import { PrometheusRegistry } from '#core/metrics/prometheus';
import { LocalStorageDriver, StorageManager } from '#core/storage/storage';

import {
	type ApplicationContextOptions,
	createApplicationContext,
} from '../../src/bootstrap/application/context';
import { createHttpAssembly } from '../../src/bootstrap/application/http';
import { APPLICATION_SETTINGS } from '../../src/bootstrap/config';
import { HEALTH_PROBES_TOKEN, type HealthProbeRuntime } from '../../src/bootstrap/health';
import { HTTP_PERSISTENCE_OPTIONS } from '../../src/bootstrap/httpPersistence';
import { httpOptions } from '../helpers/httpOptions';
import { runtimeSettings } from '../helpers/runtimeSettings';

/** A context over an in-memory cache and storage, which every application publishes. */
function context(definition: RuntimeDefinition, options: Partial<ApplicationContextOptions> = {}) {
	return createApplicationContext({
		logger: appLogger,
		workspaces: true,
		container: createDeferredServices('The fixture application has not started.'),
		...options,
		definition: {
			...definition,
			services: [
				valueService(CACHE_TOKEN, new CacheRepository(new SimpleCache())),
				valueService(STORAGE_TOKEN, new StorageManager(new LocalStorageDriver())),
				...(definition.services ?? []),
			],
		},
	});
}

test('providers set up and boot before assembly, and assembly finishes before transports', async () => {
	const trace: string[] = [];

	const owner = context(
		{
			providers: [
				{
					name: 'fixture.provider',
					setup() {
						trace.push('provider.setup');
					},
					async boot() {
						await Promise.resolve();
						trace.push('provider.boot');
					},
				},
			],
			transports: [
				{
					name: 'fixture.http',
					setup() {
						trace.push('transport.setup');
					},
				},
			],
		},
		{
			async assemble() {
				await Promise.resolve();
				trace.push('assemble');
			},
		},
	);

	const started = await owner.start();

	expect(trace).toEqual(['provider.setup', 'provider.boot', 'assemble', 'transport.setup']);
	await started.dispose();
});

function warningLogger(onWarn: () => void) {
	const warnings: [string, LogContext | undefined][] = [];

	const ignore = () => {};

	const logger: LogWriter = {
		debug: ignore,
		info: ignore,
		error: ignore,
		warn(message, context) {
			warnings.push([message, context]);
			onWarn();
		},
	};

	return { warnings, logger };
}

test('an expired post-commit budget warns through the logger of the context', async () => {
	const { promise: warned, resolve } = Promise.withResolvers<void>();

	const { warnings, logger } = warningLogger(resolve);

	// A warning that bypasses the logger also ends the observer, so the assertions report it.
	const consoleWarnings = spyOn(console, 'warn').mockImplementation(() => resolve());

	const owner = context({ providers: [], postCommitTimeoutMs: 1 }, { logger });

	const started = await owner.start();

	try {
		let executionId: string | undefined;

		await started.application.run(async (scope) => {
			executionId = scope.context.executionId;
			await scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN).afterCommit(() => warned);
		});

		expect(warnings).toEqual([
			[
				'Post-commit observers exceeded their deadline.',
				{ applicationId: started.application.id, executionId },
			],
		]);
		expect(consoleWarnings).not.toHaveBeenCalled();
	} finally {
		consoleWarnings.mockRestore();
		await started.dispose();
	}
});

/** A resource that notes when each of its shutdown hooks runs. */
function noted(events: string[], close: () => void | Promise<void> = () => {}) {
	return resourceService(createServiceToken<object>('fixture.noted'), {
		create: () => ({
			name: 'fixture.noted',
			open: () => ({ ok: true as const, value: {} }),
			flush: () => void events.push('peer flush'),
			close: () => {
				events.push('peer close');

				return close();
			},
		}),
	});
}

test('disposing a context rejects when something of the application did not close', async () => {
	const events: string[] = [];

	const started = await context({
		providers: [],
		services: [
			noted(events, () => {
				throw new Error('close failed');
			}),
		],
	}).start();

	await expect(started.dispose()).rejects.toThrow('Application shutdown is incomplete.');
});

test('metrics drain before any resource is flushed or closed', async () => {
	const events: string[] = [];

	const probes: HealthProbeRuntime = {
		hasSchema: false,
		available: () => true,
		check: async () => ({ checks: {}, ready: true }),
		schema: async () => true,
		schemaReport: async () => ({ ok: true }),
		stop() {},
		drain: async () => {},
		close: async () => {},
	};

	const http = createHttpAssembly({
		env: {},
		config: {} as never,
		production: false,
		root: process.cwd(),
		logger: appLogger,
		responsePolicy: {} as never,
		serverOptions: undefined,
		buildRoutes: () => [],
		createMetrics: () => ({
			routes: { '/metrics': async () => new Response() },
			close: async () => void events.push('metrics drain'),
		}),
	});

	const started = await context(
		{
			providers: [],
			services: [
				noted(events),
				valueService(HEALTH_PROBES_TOKEN, probes),
				valueService(APPLICATION_SETTINGS, runtimeSettings()),
				valueService(HTTP_PERSISTENCE_OPTIONS, httpOptions()),
				valueService(LOGGER_TOKEN, appLogger),
				valueService(CORE_HTTP_METRICS_TOKEN, new PrometheusRegistry()),
			],
		},
		{ assemble: http.assemble },
	).start();

	await started.dispose();
	expect(events).toEqual(['metrics drain', 'peer flush', 'peer close']);
});
