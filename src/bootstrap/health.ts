import { RedisClient } from 'bun';

import type { PersistenceInvocation } from '#core/contracts/persistence';
import { resourceService, type ServiceDeclaration } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { DATABASE_MANAGER_TOKEN } from '#core/database/tokens';
import { jsonResponse } from '#core/http/response';

type CheckStatus = 'ok' | 'error' | 'skipped';

/** One run of the schema check: why it is not ready, or what it threw. */
interface SchemaReport {
	readonly ok: boolean;
	readonly reason?: string;
	readonly error?: unknown;
}

interface DependencyChecks {
	readonly checks: Readonly<Record<string, CheckStatus>>;
	readonly ready: boolean;
}

interface HealthProbeOptions {
	readonly invoke: PersistenceInvocation;
	readonly redisUrl?: string;
	/** `true` when the schema is ready; `false` or the reason it is not. */
	readonly schemaCheck?: (signal: AbortSignal) => boolean | string | Promise<boolean | string>;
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

function createHealthProbeRuntime(options: HealthProbeOptions): HealthProbeRuntime {
	options = Object.freeze({ ...options });
	const timeoutMs = duration(options.timeoutMs ?? 1000, 5000, 'Health timeoutMs');

	const intervalMs = duration(options.intervalMs ?? 1000, 60_000, 'Health intervalMs');

	const redisUrl = options.redisUrl?.trim();

	let client: RedisClient | undefined;

	let stopped = false;

	let closing: Promise<void> | undefined;

	// A disconnected Bun client may keep its old endpoint after a container restart, so a
	// failed one is dropped and the next scheduled probe resolves the URL again.
	function disconnect(): void {
		const current = client;

		client = undefined;
		current?.close();
	}

	const failed: DependencyChecks = {
		checks: { database: 'error', redis: redisUrl ? 'error' : 'skipped' },
		ready: false,
	};

	async function pingRedis(url: string, signal: AbortSignal): Promise<CheckStatus> {
		signal.addEventListener('abort', disconnect, { once: true });
		try {
			client ??= new RedisClient(url, { connectionTimeout: timeoutMs, autoReconnect: false });

			if ((await client.ping()) === 'PONG') {
				return 'ok';
			}
		} catch {
			// Reported as the failed check below.
		} finally {
			signal.removeEventListener('abort', disconnect);
		}
		disconnect();

		return 'error';
	}

	const dependencies = boundedProbe(
		async (signal): Promise<DependencyChecks> => {
			const database = pingDatabase(options.invoke, signal);

			const redis = redisUrl ? pingRedis(redisUrl, signal) : Promise.resolve('skipped' as const);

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

	const available = () => !stopped && !options.signal?.aborted && (options.available?.() ?? true);

	const stop = () => {
		if (stopped) {
			return;
		}

		stopped = true;
		dependencies.stop();
		schema.stop();
		disconnect();
	};

	const drain = async () => {
		await Promise.all([dependencies.drain(), schema.drain()]);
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
		stop,
		drain,
		close() {
			stop();
			closing ??= (async () => {
				try {
					await drain();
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

/**
 * `/live` answers without a dependency; `/health` and `/ready` report one collection of the
 * application's checks, `/ready` naming them when `debug` is on.
 */
function createHealthRoutes(probes: HealthProbeRuntime, { debug }: { readonly debug: boolean }) {
	const unavailable: DependencyChecks = {
		checks: { database: 'error', redis: 'error' },
		ready: false,
	};

	async function readiness(signal: AbortSignal | undefined): Promise<DependencyChecks> {
		const [result, schemaReady] = await Promise.all([
			observe(probes.check(), signal, unavailable),
			observe(probes.schema(), signal, false),
		]);

		return {
			ready: result.ready && schemaReady && probes.available() && !signal?.aborted,
			checks: probes.hasSchema
				? { ...result.checks, schema: schemaReady ? 'ok' : 'error' }
				: result.checks,
		};
	}

	const plainText = (body: string, status = 200) =>
		new Response(body, {
			status,
			headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
		});

	return Object.freeze({
		'/live': () => plainText('ok'),

		'/health': async (request?: Request) => {
			const { ready } = await readiness(request?.signal);

			return plainText(ready ? 'ok' : 'degraded', ready ? 200 : 503);
		},

		'/ready': async (request?: Request) => {
			const { ready, checks } = await readiness(request?.signal);

			return jsonResponse(
				{ status: ready ? 'ready' : 'not_ready', ...(debug ? { checks } : {}) },
				{ status: ready ? 200 : 503, headers: { 'cache-control': 'no-store' } },
			);
		},
	});
}

export type { HealthProbeOptions, HealthProbeRuntime };
export {
	createHealthProbeBindings,
	createHealthProbeRuntime,
	createHealthRoutes,
	HEALTH_PROBES_TOKEN,
};
