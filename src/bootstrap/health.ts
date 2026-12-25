import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { CORE_HTTP_CLEANUP_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { resourceService, type ServiceDeclaration } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { DATABASE_MANAGER_TOKEN } from '@getstrata/core/database/tokens';
import { HttpError } from '@getstrata/core/errors/http';
import { errorResponse, jsonResponse } from '@getstrata/core/http/response';
import { RedisClient } from 'bun';

import { APPLICATION_SETTINGS } from './config';
import type { AppDependencies } from './contracts';

type CheckStatus = 'ok' | 'error' | 'skipped';

/** The probes answer reads only. */
function methodNotAllowed(request: Request): Response {
	const response = errorResponse(new HttpError(405, 'Method Not Allowed'), request, false);

	response.headers.set('allow', 'GET, HEAD');

	return response;
}

/** One run of the schema check: why it is not ready, or what it threw. */
interface SchemaReport {
	readonly ok: boolean;
	readonly reason?: string;
	readonly error?: unknown;
}

type ExtraFields =
	| Record<string, unknown>
	| ((signal: AbortSignal) => Record<string, unknown> | Promise<Record<string, unknown>>);

interface DependencyChecks {
	readonly checks: Readonly<Record<string, CheckStatus>>;
	readonly ready: boolean;
}

interface HealthRedisClient {
	ping(): Promise<unknown>;
	close(): void | Promise<void>;
}

interface HealthProbeOptions {
	readonly invoke: PersistenceInvocation;
	readonly redisUrl?: string;
	/** Borrowed client; its owner retains close responsibility. */
	readonly redisClient?: HealthRedisClient;
	/** Optional owned adapter factory; called once, not once per probe. */
	readonly createRedisClient?: (url: string) => HealthRedisClient;
	/** `true` when the schema is ready; `false` or the reason it is not. */
	readonly schemaCheck?: (signal: AbortSignal) => boolean | string | Promise<boolean | string>;
	readonly extra?: ExtraFields;
	readonly timeoutMs?: number;
	readonly intervalMs?: number;
	readonly signal?: AbortSignal;
	readonly available?: () => boolean;
}

interface HealthProbeRuntime {
	readonly hasSchema: boolean;
	available(): boolean;
	check(): Promise<DependencyChecks>;
	schema(): Promise<boolean>;
	/** The run `schema()` answers from, with what an operator needs to act on it. */
	schemaReport(): Promise<SchemaReport>;
	extra(): Promise<Record<string, unknown>>;
	stop(): void;
	drain(): Promise<void>;
	close(): Promise<void>;
}

const HEALTH_PROBES_TOKEN = createServiceToken<HealthProbeRuntime>('http.health.probes');

function duration(value: number, maximum: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
		throw new RangeError(name + ' must be a positive integer no greater than ' + maximum + '.');
	}

	return value;
}

/** One actual producer survives a waiter deadline; repeated callers cannot amplify it. */
function boundedProbe<T>(
	work: (signal: AbortSignal) => Promise<T>,
	failure: T,
	timeoutMs: number,
	intervalMs: number,
) {
	let cached: { value: T; until: number } | undefined;

	let active:
		| {
				response: Promise<T>;
				actual: Promise<void>;
				stop(): void;
		  }
		| undefined;

	return {
		read(): Promise<T> {
			if (active) {
				return active.response;
			}

			if (cached && performance.now() < cached.until) {
				return Promise.resolve(cached.value);
			}

			const controller = new AbortController();

			let complete!: (value: T) => void;

			const response = new Promise<T>((resolve) => {
				complete = resolve;
			});

			let settled = false;

			const publish = (value: T) => {
				if (!settled) {
					settled = true;
					cached = { value, until: performance.now() + intervalMs };
					complete(value);
				}
			};

			const cancel = () => {
				controller.abort(new Error('Health probe is unavailable.'));
				publish(failure);
			};

			const deadline = performance.now() + timeoutMs;

			const timer = setTimeout(cancel, timeoutMs);

			const actual = Promise.resolve()
				.then(() => {
					controller.signal.throwIfAborted();

					return work(controller.signal);
				})
				.then(
					(value) => {
						if (performance.now() >= deadline) {
							cancel();
						} else {
							publish(controller.signal.aborted ? failure : value);
						}
					},
					() => publish(failure),
				)
				.finally(() => {
					clearTimeout(timer);
					active = undefined;
				});

			active = { response, actual, stop: cancel };

			return response;
		},
		stop() {
			cached = undefined;
			active?.stop();
		},
		async drain() {
			await active?.actual;
		},
	};
}

async function pingDatabase(invoke: PersistenceInvocation, signal?: AbortSignal): Promise<boolean> {
	try {
		return await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'http.health' }, signal },
			async ({ database }) => {
				await database.execute({ text: 'SELECT 1', params: [] });

				return true;
			},
		);
	} catch {
		return false;
	}
}

async function checkRedis(client: Pick<HealthRedisClient, 'ping'>): Promise<boolean> {
	try {
		return (await client.ping()) === 'PONG';
	} catch {
		return false;
	}
}

function createHealthProbeRuntime(options: HealthProbeOptions): HealthProbeRuntime {
	options = Object.freeze({ ...options });
	const timeoutMs = duration(options.timeoutMs ?? 1000, 5000, 'Health timeoutMs');

	const intervalMs = duration(options.intervalMs ?? 1000, 60_000, 'Health intervalMs');

	const redisUrl = options.redisUrl?.trim();

	const redisExpected = Boolean(options.redisClient || redisUrl);

	let client = options.redisClient;

	let ownsClient = false;

	let stopped = false;

	let nativeClosing: Promise<void> | undefined;

	let closing: Promise<void> | undefined;

	function closeOwnedClient(): void {
		if (ownsClient && client && !nativeClosing) {
			try {
				nativeClosing = Promise.resolve(client.close());
			} catch (error) {
				nativeClosing = Promise.reject(error);
			}
			void nativeClosing.catch(() => {});
		}
	}

	// A disconnected Bun client may keep its old endpoint after a container restart.
	// Retain healthy connections and resolve the URL again on the next scheduled probe.
	function retireTransport(): void {
		if (!stopped && ownsClient && !options.createRedisClient && client instanceof RedisClient) {
			const disconnected = client;

			client = undefined;
			ownsClient = false;
			disconnected.close();
		}
	}

	const failed: DependencyChecks = {
		checks: { database: 'error', redis: redisExpected ? 'error' : 'skipped' },
		ready: false,
	};

	const dependencies = boundedProbe(
		async (signal): Promise<DependencyChecks> => {
			const database = pingDatabase(options.invoke, signal);

			const redis = (async (): Promise<CheckStatus> => {
				try {
					if (!client && redisUrl) {
						client = options.createRedisClient
							? options.createRedisClient(redisUrl)
							: new RedisClient(redisUrl, {
									connectionTimeout: timeoutMs,
									autoReconnect: false,
								});
						ownsClient = true;

						if (stopped) {
							closeOwnedClient();

							return 'error';
						}
					}

					if (!client) {
						return 'skipped';
					}

					signal.addEventListener('abort', retireTransport, { once: true });

					if (await checkRedis(client)) {
						return 'ok';
					}

					retireTransport();

					return 'error';
				} catch {
					return 'error';
				} finally {
					signal.removeEventListener('abort', retireTransport);
				}
			})();

			const [databaseReady, redisStatus] = await Promise.all([database, redis]);

			return {
				checks: { database: databaseReady ? 'ok' : 'error', redis: redisStatus },
				ready: databaseReady && redisStatus !== 'error',
			};
		},
		failed,
		timeoutMs,
		intervalMs,
	);

	const schema = boundedProbe(
		async (signal): Promise<SchemaReport> => {
			try {
				const result = (await options.schemaCheck?.(signal)) ?? true;

				return result === true
					? { ok: true }
					: { ok: false, reason: result || 'The schema check reports not ready.' };
			} catch (error) {
				return { ok: false, error };
			}
		},
		{ ok: false, reason: 'The schema check did not finish.' },
		timeoutMs,
		intervalMs,
	);

	const extra = boundedProbe(
		async (signal) => {
			if (!options.extra) {
				return {};
			}

			return typeof options.extra === 'function' ? await options.extra(signal) : options.extra;
		},
		{},
		timeoutMs,
		intervalMs,
	);

	const available = () => !stopped && !options.signal?.aborted && (options.available?.() ?? true);

	const stop = () => {
		if (stopped) {
			return;
		}

		stopped = true;
		dependencies.stop();
		schema.stop();
		extra.stop();

		closeOwnedClient();
	};

	const drain = async () => {
		await Promise.all([dependencies.drain(), schema.drain(), extra.drain()]);
	};

	if (options.signal?.aborted) {
		stop();
	} else {
		options.signal?.addEventListener('abort', stop, { once: true });
	}

	return Object.freeze({
		hasSchema: options.schemaCheck !== undefined,
		available,
		check: () => (available() ? dependencies.read() : Promise.resolve(failed)),
		schema: async () => available() && (await schema.read()).ok,
		schemaReport: () =>
			available()
				? schema.read()
				: Promise.resolve({ ok: false, reason: 'The application is not available.' }),
		extra: () => (available() ? extra.read() : Promise.resolve({})),
		stop,
		drain,
		close() {
			stop();
			closing ??= (async () => {
				try {
					await drain();
					await nativeClosing;
				} finally {
					options.signal?.removeEventListener('abort', stop);
				}
			})();

			return closing;
		},
	});
}

function createHealthProbeBindings(
	options: Omit<HealthProbeOptions, 'signal'>,
): readonly ServiceDeclaration[] {
	const snapshot = Object.freeze({
		...options,
		timeoutMs: duration(options.timeoutMs ?? 1000, 5000, 'Health timeoutMs'),
		intervalMs: duration(options.intervalMs ?? 1000, 60_000, 'Health intervalMs'),
	});

	return Object.freeze([
		resourceService(HEALTH_PROBES_TOKEN, {
			lifetime: 'application',
			dependencies: [DATABASE_MANAGER_TOKEN] as const,
			create: () => ({
				name: 'http.health.probes',
				open: (signal) => ({ ok: true, value: createHealthProbeRuntime({ ...snapshot, signal }) }),
				stop: (runtime) => runtime.stop(),
				drain: (runtime) => runtime.drain(),
				close: (runtime) => runtime.close(),
			}),
		}),
	]);
}

interface CreateHealthRoutesOptions {
	pingOnHealth?: boolean;
	schemaCheck?: HealthProbeOptions['schemaCheck'];
	healthFormat?: 'json' | 'text';
	extra?: ExtraFields;
	/** Borrow an application-owned runtime when routes are composed from bindings. */
	probes?: HealthProbeRuntime;
	timeoutMs?: number;
	intervalMs?: number;
}

/** Cancelling one HTTP waiter never cancels the shared application probe. */
async function observe<T>(
	actual: Promise<T>,
	signal: AbortSignal | undefined,
	failure: T,
): Promise<T> {
	if (!signal) {
		return actual;
	}

	if (signal.aborted) {
		return failure;
	}

	let abort!: () => void;

	try {
		return await Promise.race([
			actual,
			new Promise<T>((resolve) => {
				abort = () => resolve(failure);
				signal.addEventListener('abort', abort, { once: true });
			}),
		]);
	} finally {
		signal.removeEventListener('abort', abort);
	}
}

class HealthRoutes {
	#probes: HealthProbeRuntime;
	#options: CreateHealthRoutesOptions;
	#debug: boolean;

	constructor(dependencies: AppDependencies, options: CreateHealthRoutesOptions) {
		this.#options = Object.freeze({ ...options });

		const settings = dependencies.container.has(APPLICATION_SETTINGS)
			? dependencies.container.resolve(APPLICATION_SETTINGS)
			: undefined;

		this.#probes =
			options.probes ??
			createHealthProbeRuntime({
				invoke: dependencies.invoke,
				redisUrl: settings?.redisUrl.trim() || undefined,
				schemaCheck: options.schemaCheck,
				extra: options.extra,
				timeoutMs: options.timeoutMs,
				intervalMs: options.intervalMs,
			});
		this.#debug = settings?.debug === true;

		if (!options.probes && dependencies.container.has(CORE_HTTP_CLEANUP_TOKEN)) {
			dependencies.container.resolve(CORE_HTTP_CLEANUP_TOKEN)(() => this.close());
		}
	}

	close(): Promise<void> {
		return this.#probes.close();
	}

	'/live' = (request?: Request) => {
		if (request && request.method !== 'GET' && request.method !== 'HEAD') {
			return methodNotAllowed(request);
		}

		return new Response(request?.method === 'HEAD' ? null : 'ok', {
			headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
		});
	};

	'/health' = async (request?: Request) => {
		if (request && request.method !== 'GET' && request.method !== 'HEAD') {
			return methodNotAllowed(request);
		}

		const headers = { 'cache-control': 'no-store' };

		const text = this.#options.healthFormat === 'text';

		const unavailable: DependencyChecks = {
			checks: { database: 'error', redis: 'error' },
			ready: false,
		};

		if (!this.#options.pingOnHealth) {
			const metadata = text ? {} : await observe(this.#probes.extra(), request?.signal, {});

			return text
				? new Response('ok', {
						headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
					})
				: jsonResponse({ status: 'ok', ...metadata }, { headers });
		}

		const [result, schemaReady, metadata] = await Promise.all([
			observe(this.#probes.check(), request?.signal, unavailable),
			observe(this.#probes.schema(), request?.signal, false),
			text ? Promise.resolve({}) : observe(this.#probes.extra(), request?.signal, {}),
		]);

		const checks = { ...result.checks };

		if (this.#probes.hasSchema) {
			checks.schema = schemaReady ? 'ok' : 'error';
		}

		const ready =
			result.ready && schemaReady && this.#probes.available() && !request?.signal.aborted;

		return text
			? new Response(ready ? 'ok' : 'degraded', {
					status: ready ? 200 : 503,
					headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
				})
			: jsonResponse(
					{ status: ready ? 'ok' : 'error', checks, ...metadata },
					{
						status: ready ? 200 : 503,
						headers,
					},
				);
	};

	'/ready' = async (request?: Request) => {
		if (request?.signal.aborted) {
			return jsonResponse(
				{ status: 'not_ready' },
				{
					status: 503,
					headers: { 'cache-control': 'no-store' },
				},
			);
		}

		const unavailable: DependencyChecks = {
			checks: { database: 'error', redis: 'error' },
			ready: false,
		};

		const [result, schemaReady, metadata] = await Promise.all([
			observe(this.#probes.check(), request?.signal, unavailable),
			observe(this.#probes.schema(), request?.signal, false),
			this.#debug ? observe(this.#probes.extra(), request?.signal, {}) : Promise.resolve({}),
		]);

		const ready =
			result.ready && schemaReady && this.#probes.available() && !request?.signal.aborted;

		const checks = this.#probes.hasSchema
			? { ...result.checks, schema: schemaReady ? 'ok' : 'error' }
			: result.checks;

		return jsonResponse(
			{
				status: ready ? 'ready' : 'not_ready',
				...(this.#debug ? { checks, ...metadata } : {}),
			},
			{ status: ready ? 200 : 503, headers: { 'cache-control': 'no-store' } },
		);
	};
}

function createHealthRoutes(
	dependencies: AppDependencies,
	options: CreateHealthRoutesOptions = {},
) {
	return new HealthRoutes(dependencies, options);
}

export type {
	CreateHealthRoutesOptions,
	HealthProbeOptions,
	HealthProbeRuntime,
	HealthRedisClient,
	SchemaReport,
};
export {
	checkRedis,
	createHealthProbeBindings,
	createHealthProbeRuntime,
	createHealthRoutes,
	HEALTH_PROBES_TOKEN,
	pingDatabase,
};
