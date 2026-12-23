import type { CacheLike } from '../../types/services';
import type { ThrottleStore } from '../http/throttleMiddleware';

import type { Job, JobContext } from './job';

interface JobInvocation {
	readonly context: JobContext;
	readonly payload: Readonly<Record<string, unknown>>;
}

export type JobMiddleware = (
	invocation: JobInvocation,
	next: (signal?: AbortSignal) => Promise<void>,
) => Promise<void>;

type JobKey = string | ((invocation: JobInvocation) => string);

function identity(key: JobKey, input: JobInvocation) {
	const name = typeof key === 'function' ? key(input) : key;

	if (typeof name !== 'string' || !name.trim() || name.length > 512 || !name.isWellFormed()) {
		throw new TypeError('Expected a bounded job middleware key.');
	}

	return Bun.SHA256.hash(JSON.stringify([input.context.tenant?.id ?? null, name]), 'hex');
}

/** Use the application cache. The verified job identity also scopes unpartitioned stores. */
export function withoutOverlapping(
	cache: Pick<CacheLike, 'lock'>,
	key: JobKey,
	leaseMs: number,
): JobMiddleware {
	return async (input, next) => {
		const lockKey = `jobs:${identity(key, input)}`;

		const flow = input.context.flow;

		if (flow) {
			// A flow's outer outbox transaction owns final commit after this middleware returns.
			const [row] = await flow.transaction.execute<{ acquired: boolean }>({
				text: 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
				params: [lockKey],
			});

			if (!row?.acquired) {
				throw new Error('Job overlap prevented.');
			}
		}

		const result = await cache.lock(lockKey, leaseMs, ({ signal }) => next(signal));

		if (!result.acquired) {
			throw new Error('Job overlap prevented.');
		}
	};
}

/** A quota rejection consumes an ordinary attempt and observes the configured backoff. */
export function rateLimited(
	store: Pick<ThrottleStore, 'attempt'>,
	namespace: string,
	options: { key: JobKey; maxAttempts: number; decaySeconds: number },
): JobMiddleware {
	const { key, maxAttempts, decaySeconds } = options;

	if (
		typeof namespace !== 'string' ||
		!/^[a-zA-Z0-9._-]{1,128}$/.test(namespace) ||
		!Number.isSafeInteger(maxAttempts) ||
		maxAttempts < 1 ||
		!Number.isSafeInteger(decaySeconds) ||
		decaySeconds < 1 ||
		decaySeconds > 2147483
	) {
		throw new RangeError('Invalid job rate limit or application namespace.');
	}

	const scope = namespace + ':jobs';

	return async (input, next) => {
		const decision = await store.attempt(scope + ':' + identity(key, input), {
			scope,
			maxAttempts,
			decaySeconds,
		});

		if (decision !== 'allowed') {
			throw new Error('Job quota refused or unavailable.');
		}

		await next();
	};
}

/** Every entered continuation stays owned, even if a middleware forgets to await it. */
export function runJobHandler(
	job: Job,
	payload: Record<string, unknown>,
	context: JobContext,
	handle: (scope: JobContext) => Promise<void>,
): Promise<void> {
	const middleware = job.middleware;

	if (!middleware?.length) {
		return handle(context);
	}

	const steps = [...middleware];

	async function run(index: number, scope: JobContext): Promise<void> {
		scope.signal.throwIfAborted();

		if (index === steps.length) {
			return handle(scope);
		}

		const step = steps[index];

		if (typeof step !== 'function') {
			throw new TypeError('Invalid job middleware.');
		}

		let child: Promise<void> | undefined;

		let active = true;

		try {
			await step({ payload, context: scope }, (signal) => {
				if (!active || child) {
					throw new Error('Job middleware must invoke next exactly once.');
				}

				child = run(
					index + 1,
					signal ? { ...scope, signal: AbortSignal.any([signal, scope.signal]) } : scope,
				);
				void child.catch(() => {});

				return child;
			});
		} finally {
			active = false;
			await child;
		}

		if (!child) {
			throw new Error('Job middleware did not invoke next.');
		}
	}

	return run(0, context);
}
