import { createHash } from 'node:crypto';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

import { failureDiagnostics } from '../logging/transportErrorCodes';
import { isProductionEnv } from '../runtime/appEnv';
import { runLeaseHeartbeat } from '../runtime/leaseHeartbeat';

import { failedSchedule, type TaskDiagnostic } from './failures';

export { SchedulerRunError, schedulerFailures } from './failures';
import {
	RedisSchedulerLeaseStore,
	type SchedulerLeaseStore,
	SingleRunnerLeaseStore,
} from './leases';
import { assertScheduleExpression, isScheduleExpressionDue } from './osCron';

type ScheduledTaskContext = {
	taskName: string;
	occurrenceId: string;
	scheduledAt: Date;
	/** Aborted on loss/uncertainty of lease ownership, not normal admission shutdown. */
	signal: AbortSignal;
	assertOwnership(): Promise<void>;
};

type ScheduledTaskOptions = {
	/** Replay due minutes within this window, using the original Redis occurrence keys. */
	readonly catchUpMinutes?: number;
};

type ScheduledTask = ScheduledTaskOptions & {
	expression: string;
	name: string;
	run: (context: ScheduledTaskContext) => void | Promise<void>;
};

type SchedulerCoordination = 'redis' | 'single-runner';

/**
 * What one run needs. The runner reads no environment and opens no connection: the caller
 * passes the coordination it chose and, for Redis, the lease store
 * (`createSchedulerLeaseStore`), which it closes when it is done.
 */
type SchedulerRunOptions = {
	signal?: AbortSignal;
	/** `redis` coordinates replicas through `leaseStore`; `single-runner` trusts one process. */
	coordination: SchedulerCoordination;
	/** Scopes occurrence IDs; use the namespace the lease store was built with. */
	namespace: string;
	/**
	 * Required for `redis` coordination. A single runner without one keeps its leases in
	 * memory, one store per schedule.
	 */
	leaseStore?: SchedulerLeaseStore;
	leaseMs?: number;
	renewalMs?: number;
	/** How long completed and failed records stay, so peers skip the occurrence. */
	completedRetentionMs?: number;
	/**
	 * Also run occurrences recorded as failed. Only for a deliberate retry, with the original
	 * `now`: by default a failed occurrence is not run again, by this or any other runner.
	 */
	retryFailed?: boolean;
	/**
	 * Called when this runner has claimed a task, just before its handler runs. A throw fails
	 * that task like a handler error.
	 */
	onTaskStart?: (task: { readonly name: string; readonly scheduledAt: Date }) => void;
};

/** What a caller reads from its environment to build the lease store a run uses. */
type SchedulerCoordinationSettings = {
	readonly coordination: SchedulerCoordination;
	readonly namespace: string;
	/** The coordination Redis; required for `redis` coordination. */
	readonly redisUrl?: string;
	/** The lease the runs will use, which bounds the command timeout. */
	readonly leaseMs?: number;
	readonly commandTimeoutMs?: number;
};

class SchedulerLeaseLostError extends Error {
	constructor(taskName: string, options?: ErrorOptions) {
		super(`Scheduler lease lost for task ${taskName}.`, options);
		this.name = 'SchedulerLeaseLostError';
	}
}

class Schedule {
	private readonly tasks: ScheduledTask[] = [];
	command(
		expression: string,
		name: string,
		run: ScheduledTask['run'],
		options: ScheduledTaskOptions = {},
	): this {
		assertScheduleExpression(expression);

		if (typeof run !== 'function') {
			throw new TypeError('Scheduled task handler must be a function.');
		}

		const normalized = name.trim();

		if (
			!normalized ||
			normalized.length > 200 ||
			this.tasks.some((task) => task.name === normalized)
		) {
			throw new TypeError(
				'Scheduled task names must be nonempty and unique (at most 200 characters).',
			);
		}

		if (this.tasks.length >= 4096) {
			throw new RangeError('A schedule supports at most 4096 tasks.');
		}

		const catchUpMinutes = bounded(options.catchUpMinutes ?? 0, 0, 60, 'catchUpMinutes');

		this.tasks.push(
			Object.freeze({
				expression,
				name: normalized,
				run,
				...(catchUpMinutes ? { catchUpMinutes } : {}),
			}),
		);

		return this;
	}
	dueTasks(now = new Date()): ScheduledTask[] {
		return this.tasks.filter((task) => isScheduleExpressionDue(task.expression, now));
	}
	dueOccurrences(
		now: Date,
		coordination: SchedulerCoordination,
		retention = 7 * 86400_000,
		catchUp = true,
	) {
		const current = Math.floor(now.getTime() / 60_000) * 60_000;

		const due: { task: ScheduledTask; occurrenceId: string }[] = [];

		for (const task of this.tasks) {
			const window = task.catchUpMinutes ?? 0;

			if (!window || !catchUp) {
				continue;
			}

			if (
				coordination !== 'redis' ||
				!Number.isSafeInteger(retention) ||
				retention < (window + 1) * 60_000
			) {
				throw new Error(
					'Scheduler catch-up requires Redis coordination with retention covering the entire window.',
				);
			}

			for (let offset = window; offset > 0; offset--) {
				const minute = current - offset * 60_000;

				if (isScheduleExpressionDue(task.expression, new Date(minute))) {
					due.push({ task, occurrenceId: String(minute) });
				}
			}
		}

		for (const task of this.dueTasks(now)) {
			due.push({ task, occurrenceId: String(current) });
		}

		return due;
	}
	tasksList(): ScheduledTask[] {
		return [...this.tasks];
	}
}

const localStores = new WeakMap<Schedule, SingleRunnerLeaseStore>();

/** One in-memory store per schedule, so runs of the same schedule exclude each other. */
function singleRunnerStore(schedule: Schedule): SingleRunnerLeaseStore {
	let local = localStores.get(schedule);

	if (!local) {
		local = new SingleRunnerLeaseStore();
		localStores.set(schedule, local);
	}

	return local;
}

function bounded(value: number, min: number, max: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new RangeError(`Invalid scheduler ${name}.`);
	}

	return value;
}

const SCHEDULER_COORDINATIONS = ['redis', 'single-runner'] as const;

/** The typed scheduler variables the framework reads. */
const schedulerEnvSchema = defineEnvSchema({
	SCHEDULER_COORDINATION: { oneOf: SCHEDULER_COORDINATIONS },
});

/** Redis leases in production, one runner elsewhere, unless SCHEDULER_COORDINATION says. */
function schedulerCoordination(
	env: Readonly<Record<string, string | undefined>>,
): SchedulerCoordination {
	return (
		resolveEnv(schedulerEnvSchema, env).SCHEDULER_COORDINATION ??
		(isProductionEnv(env) ? 'redis' : 'single-runner')
	);
}

function assertCoordination(coordination: unknown): asserts coordination is SchedulerCoordination {
	if (!SCHEDULER_COORDINATIONS.some((supported) => supported === coordination)) {
		throw new TypeError('Unsupported scheduler coordination.');
	}
}

function schedulerNamespace(namespace: unknown): string {
	const trimmed = typeof namespace === 'string' ? namespace.trim() : '';

	if (!trimmed || trimmed.length > 512) {
		throw new TypeError('Invalid scheduler namespace.');
	}

	return trimmed;
}

function leaseDuration(leaseMs: number | undefined): number {
	return bounded(leaseMs ?? 30_000, 100, 3_600_000, 'leaseMs');
}

/**
 * The lease store the settings call for: a Redis store, which the caller closes after its
 * runs, or undefined for a single runner. Its command timeout defaults to a quarter of the
 * lease, at most one second, and may not exceed a third of the lease.
 */
function createSchedulerLeaseStore(
	settings: SchedulerCoordinationSettings,
): RedisSchedulerLeaseStore | undefined {
	assertCoordination(settings.coordination);
	const namespace = schedulerNamespace(settings.namespace);

	if (settings.coordination !== 'redis') {
		return undefined;
	}

	const leaseMs = leaseDuration(settings.leaseMs);

	const commandTimeoutMs = bounded(
		settings.commandTimeoutMs ?? Math.min(1000, Math.floor(leaseMs / 4)),
		1,
		Math.floor(leaseMs / 3),
		'commandTimeoutMs',
	);

	const redisUrl = settings.redisUrl?.trim();

	if (!redisUrl) {
		throw new Error('Redis scheduler coordination requires REDIS_URL.');
	}

	return new RedisSchedulerLeaseStore({ redisUrl, namespace, commandTimeoutMs });
}

async function runDueScheduledTasks(
	schedule: Schedule,
	now: Date,
	options: SchedulerRunOptions,
): Promise<number> {
	const timestamp = now.getTime();

	if (!Number.isFinite(timestamp)) {
		throw new TypeError('Invalid scheduler date.');
	}

	// Settings are checked even when nothing is due, so a misconfigured runner fails at once.
	const coordination: unknown = options?.coordination;

	assertCoordination(coordination);
	const namespace = schedulerNamespace(options.namespace);

	if (coordination === 'redis' && !options.leaseStore) {
		throw new TypeError(
			'Redis scheduler coordination requires a lease store (see createSchedulerLeaseStore).',
		);
	}

	const leaseMs = leaseDuration(options.leaseMs);

	const renewalMs = bounded(
		options.renewalMs ?? Math.floor(leaseMs / 3),
		1,
		Math.floor(leaseMs / 3),
		'renewalMs',
	);

	const retention = bounded(
		options.completedRetentionMs ?? 7 * 86400_000,
		leaseMs,
		2_147_483_647,
		'completedRetentionMs',
	);

	const due = schedule.dueOccurrences(now, coordination, retention, !options.retryFailed);

	if (!due.length || options.signal?.aborted) {
		return 0;
	}

	const store = options.leaseStore ?? singleRunnerStore(schedule);

	let completed = 0;

	const errors: unknown[] = [];

	const failedTasks: string[] = [];

	const diagnostics: TaskDiagnostic[] = [];

	const recordFailure = (task: ScheduledTask, error: unknown, stage: string) => {
		diagnostics.push({
			taskName: task.name,
			coordination,
			stage,
			...failureDiagnostics(error),
		});
		failedTasks.push(task.name);
		errors.push(error);
	};

	for (const { task, occurrenceId } of due) {
		if (options.signal?.aborted) {
			break;
		}

		try {
			const lease = { taskId: task.name, occurrenceId, token: crypto.randomUUID() };

			if (!(await store.acquire(lease, leaseMs, { retryFailed: options.retryFailed === true }))) {
				continue;
			}

			if (options.signal?.aborted) {
				await store.release(lease);
				break;
			}

			const controller = new AbortController();

			let lost: SchedulerLeaseLostError | undefined;

			const lose = (cause?: unknown) => {
				lost ??= new SchedulerLeaseLostError(task.name, { cause });
				controller.abort(lost);

				return lost;
			};

			const heartbeat = runLeaseHeartbeat({
				leaseMs,
				intervalMs: renewalMs,
				renew: () => store.renew(lease, leaseMs),
				onLost: (loss) =>
					lose(
						loss.reason === 'failed'
							? loss.error
							: loss.reason === 'expired'
								? new Error('No renewal confirmed the scheduler lease in time.')
								: undefined,
					),
			});

			let stage = 'handler';

			try {
				options.onTaskStart?.({ name: task.name, scheduledAt: new Date(Number(occurrenceId)) });
				await task.run({
					taskName: task.name,
					occurrenceId: createHash('sha256')
						.update(JSON.stringify([namespace, task.name, occurrenceId]))
						.digest('hex'),
					scheduledAt: new Date(Number(occurrenceId)),
					signal: controller.signal,
					async assertOwnership() {
						// Recheck after the await: its continuation may run after the local deadline.
						if (lost || !(await heartbeat.confirm()) || !heartbeat.check()) {
							throw lost ?? lose();
						}
					},
				});
				stage = 'lease completion';
				await heartbeat.stop();

				if (!heartbeat.check() || lost || !(await store.complete(lease, retention))) {
					throw lost ?? lose();
				}

				completed++;
			} catch (error) {
				await heartbeat.stop();
				recordFailure(task, error, lost ? 'lease ownership' : stage);
				// The occurrence was attempted. Record it so no runner starts it again
				// (a failure that releases it would let each replica retry it in turn).
				try {
					await store.fail(lease, retention);
				} catch (recordError) {
					recordFailure(task, recordError, 'failure recording');
				}
			}
		} catch (error) {
			recordFailure(task, error, 'lease coordination');
		}
	}

	if (errors.length > 0) {
		// Keep original failure identities (including secondary release errors) for callers.
		throw failedSchedule(errors, failedTasks, diagnostics);
	}

	return completed;
}

export type { SchedulerAcquireOptions, SchedulerLease, SchedulerLeaseStore } from './leases';
export type {
	ScheduledTask,
	ScheduledTaskContext,
	ScheduledTaskOptions,
	SchedulerCoordination,
	SchedulerCoordinationSettings,
	SchedulerRunOptions,
};
export {
	createSchedulerLeaseStore,
	RedisSchedulerLeaseStore,
	runDueScheduledTasks,
	SCHEDULER_COORDINATIONS,
	Schedule,
	SchedulerLeaseLostError,
	schedulerCoordination,
	schedulerEnvSchema,
};

function wallTime(time: string) {
	if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
		throw new RangeError('Expected scheduler wall time in HH:mm format.');
	}

	return `${Number(time.slice(3))} ${Number(time.slice(0, 2))}`;
}

/** Calendar expressions usable with command, task and forEachTenant. */
export const every = Object.freeze({
	minutes(step: number) {
		if (60 % bounded(step, 1, 59, 'minute interval') !== 0) {
			throw new RangeError('A minute interval must divide one hour evenly.');
		}

		return `*/${step} * * * *`;
	},
	hourAt: (minute: number) => `${bounded(minute, 0, 59, 'minute')} * * * *`,
	dayAt: (time: string) => `${wallTime(time)} * * *`,
	weekdayAt: (time: string) => `${wallTime(time)} * * 1-5`,
	weekOn: (weekday: number, time: string) =>
		`${wallTime(time)} * * ${bounded(weekday, 0, 6, 'weekday')}`,
	monthOn: (day: number, time: string) => `${wallTime(time)} ${bounded(day, 1, 31, 'day')} * *`,
});
