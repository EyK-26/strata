import { AsyncLocalStorage } from 'node:async_hooks';

import { databaseFailure, PersistenceError } from '@getstrata/core/database/errors';

import {
	runTransactionModels,
	runWithTransactionLineage,
	type SessionOwnerIdentity,
} from '#strata-orm-internal';

import type { ExecutionContext } from '../contracts/application';
import type { ExecutionOperations } from '../contracts/executionOperations';
import type { Joined, OwnedBoundary, OwnedExecution } from '../contracts/executionOwnership';

import type {
	ControlEvidence,
	DatabaseCapabilities,
	DataDisposition,
	Decision,
	DecisionStage,
	FailureTag,
	NativeState,
	RawPin,
	RawPool,
	RawTransaction,
	SavepointTerminal,
	SqlStatement,
	Terminal,
	TransactionOptions,
} from './driverPorts';
import type { AttachedSession, BoundRegistry, SessionAuthority } from './modelRegistry';
import { recordDatabaseQuery } from './queryDiagnostics';
import type { DatabaseSession } from './session';
import type { SqlDialect } from './sqlDialects';
import { assertBusinessTransactionSql, transactionBeginSql } from './transactionSql';

/**
 * Adjacent registrations with one key collect into a shared identity after commit, then
 * only their first work callback runs. Ordinary callbacks separate batches. Rolled-back
 * savepoints contribute neither collection nor work.
 */
interface AfterCommitBatch {
	readonly key: object;
	readonly collect: (identity: object) => void;
}

interface TransactionSession extends BoundRegistry {
	readonly dialect: SqlDialect;
	readonly capabilities: DatabaseCapabilities;
	execute<Row>(statement: SqlStatement): Promise<readonly Row[]>;
	transaction<T>(work: (tx: TransactionSession) => T | Promise<T>): Promise<T>;
	/** Joins work after commit. Observe the active execution context signal for cooperative cancellation. */
	afterCommit(work: () => void | Promise<void>, batch?: AfterCommitBatch): void;
	requestRollback(): void;
}

// Source-private registration only. Dispatchers never receive the session, and
// the facade still checks branch identity, ownership and lifetime at registration.
const commitRegistration = new AsyncLocalStorage<TransactionSession['afterCommit']>();

export function deferUntilCommit(work: () => Promise<void>): boolean {
	const register = commitRegistration.getStore();

	if (!register) {
		return false;
	}

	register(work);

	return true;
}

type Observer = {
	readonly work: () => void | Promise<void>;
	readonly batch: AfterCommitBatch | undefined;
};

type Business<T> =
	| Readonly<{ kind: 'not-admitted'; error: unknown }>
	| Readonly<{
			kind: 'joined';
			observation: Joined<T>;
			requestedRollback: boolean;
			sqlFailure: FailureTag | null;
			poisoned: boolean;
			childFailure: FailureTag | null;
			observers: readonly Observer[];
	  }>;

type RestoreHistory =
	| {
			readonly kind: 'restore';
			readonly restore: () => undefined;
			consumed: boolean;
			outerOnly: boolean;
	  }
	| { readonly kind: 'child'; readonly entries: RestoreHistory[] };

type Branch = {
	readonly pool: RawPool;
	readonly raw: RawTransaction;
	phase: 'open' | 'joining' | 'terminal';
	child: boolean;
	rollback: boolean;
	sqlFailure: FailureTag | null;
	poison: FailureTag | null;
	childFailure: FailureTag | null;
	readonly observers: Observer[];
	readonly restores: RestoreHistory[];
};

type Attempt<T> = {
	stage: DecisionStage<Business<T>>;
	business?: Business<T>;
	terminal?: Terminal<Business<T>> | SavepointTerminal<Business<T>>;
	nativeFailure: FailureTag | null;
	nativeState: NativeState;
	releaseAcknowledged: boolean;
	checkoutFailed: boolean;
	preAdmissionFailure?: FailureTag;
	branch?: Branch;
	readonly restores: RestoreHistory[];
};

function rejected<T>(error: unknown): Promise<T> {
	const promise = Promise.reject<T>(error);

	void promise.catch(() => {});

	return promise;
}

function failure(error: unknown): FailureTag {
	return Object.freeze({ error });
}

function scopeError(): PersistenceError {
	return new PersistenceError('DATABASE_TRANSACTION_SCOPE');
}

function signalAccessor(): (this: AbortSignal) => unknown {
	const getter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get;

	if (!getter) {
		throw new TypeError('Platform AbortSignal accessors are required.');
	}

	return getter;
}

const signalAborted = signalAccessor();

const throwIfAborted = AbortSignal.prototype.throwIfAborted;

function checkSignal(signal: AbortSignal | undefined): void {
	if (signal !== undefined) {
		throwIfAborted.call(signal);
	}
}

function snapshotTransactionOptions(input: TransactionOptions): TransactionOptions {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new PersistenceError('DATABASE_CONFIG_INVALID');
	}

	const prototype = Object.getPrototypeOf(input);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new PersistenceError('DATABASE_CONFIG_INVALID');
	}

	const result: {
		acquisitionSignal?: AbortSignal;
		acquisitionMetrics?: TransactionOptions['acquisitionMetrics'];
		isolation?: TransactionOptions['isolation'];
		readOnly?: boolean;
	} = {};

	for (const key of Reflect.ownKeys(input)) {
		if (
			key !== 'acquisitionSignal' &&
			key !== 'acquisitionMetrics' &&
			key !== 'isolation' &&
			key !== 'readOnly'
		) {
			throw new PersistenceError('DATABASE_CONFIG_INVALID');
		}

		const descriptor = Object.getOwnPropertyDescriptor(input, key);

		if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
			throw new PersistenceError('DATABASE_CONFIG_INVALID');
		}

		if (descriptor.value !== undefined) {
			result[key] = descriptor.value;
		}
	}

	if (result.acquisitionSignal !== undefined) {
		signalAborted.call(result.acquisitionSignal);
	}

	try {
		transactionBeginSql(result);
	} catch {
		throw new PersistenceError('DATABASE_CONFIG_INVALID');
	}

	return Object.freeze(result);
}

/** Captures the parameter ARRAY; native bind-value codec/reference semantics remain unchanged. */
function snapshotStatement(input: SqlStatement): SqlStatement {
	if (!input || typeof input !== 'object') {
		throw new PersistenceError('DATABASE_CONFIG_INVALID');
	}

	const text = Object.getOwnPropertyDescriptor(input, 'text');

	const params = Object.getOwnPropertyDescriptor(input, 'params');

	if (
		!text ||
		!('value' in text) ||
		typeof text.value !== 'string' ||
		!text.value.trim() ||
		!params ||
		!('value' in params) ||
		!Array.isArray(params.value)
	) {
		throw new PersistenceError('DATABASE_CONFIG_INVALID');
	}

	const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(
		params.value,
	);

	const length: unknown = descriptors.length?.value;

	if (
		typeof length !== 'number' ||
		!Number.isSafeInteger(length) ||
		length < 0 ||
		length > 0xffffffff
	) {
		throw new PersistenceError('DATABASE_CONFIG_INVALID');
	}

	const copied: unknown[] = [];

	for (let index = 0; index < length; index++) {
		const item = descriptors[String(index)];

		if (!item || !('value' in item)) {
			throw new PersistenceError('DATABASE_CONFIG_INVALID');
		}

		copied.push(item.value);
	}

	return Object.freeze({ text: text.value, params: Object.freeze(copied) });
}

function summary(errors: readonly unknown[]): unknown {
	if (errors.length === 1) {
		return errors[0];
	}

	const result = new AggregateError([...errors], 'Database transaction failures.', {
		cause: errors[0],
	});

	Object.freeze(result.errors);

	return Object.freeze(result);
}

function actualResult<T>(business: Business<T> | undefined) {
	return business?.kind === 'joined' && business.observation.invoked
		? business.observation.body
		: undefined;
}

function healthy<T>(business: Business<T>): boolean {
	return (
		business.kind === 'joined' &&
		business.observation.body.ok &&
		!business.observation.strictFailed &&
		!business.observation.retained &&
		!business.requestedRollback &&
		business.sqlFailure === null &&
		!business.poisoned
	);
}

/** One execution-local persistence context; task and resource ownership stay in the kernel. */
class TransactionRuntime {
	// A session with no transaction has no branch to propagate. Each runtime
	// still owns its own storage from the first transaction onwards.
	private branches?: AsyncLocalStorage<Branch | undefined>;
	private get storage(): AsyncLocalStorage<Branch | undefined> {
		this.branches ??= new AsyncLocalStorage<Branch | undefined>();

		return this.branches;
	}

	constructor(
		private readonly context: ExecutionContext,
		private readonly operations: ExecutionOperations,
		private readonly ownership: OwnedExecution,
		private readonly attachRegistry: (
			attached: AttachedSession,
			authority: SessionAuthority,
		) => BoundRegistry,
		private readonly rootSession: (pool: RawPool) => DatabaseSession,
		private readonly ownerForPool: (pool: RawPool) => SessionOwnerIdentity,
	) {}

	assertOutside(): void {
		this.operations.assertActive();

		if (this.branches?.getStore()) {
			throw scopeError();
		}
	}

	private facade(
		branch: Branch,
		boundary: OwnedBoundary,
	): {
		session: TransactionSession;
		/** Run a checked statement whose rows `send` yields. */
		issue<Row>(
			statement: SqlStatement,
			send: () => Promise<readonly Row[]>,
		): Promise<readonly Row[]>;
	} {
		let registry: BoundRegistry;

		const assertActive = () => {
			this.operations.assertActive();

			if (
				this.storage.getStore() !== branch ||
				branch.phase === 'terminal' ||
				branch.child ||
				branch.poison
			) {
				throw scopeError();
			}

			boundary.assertWithin();
		};

		const run = <T>(work: () => T | Promise<T>): Promise<T> => {
			try {
				assertActive();

				return this.operations.operation(() => {
					assertActive();

					return work();
				});
			} catch (error) {
				return rejected(error);
			}
		};

		const issue = <Row>(
			statement: SqlStatement,
			send: () => Promise<readonly Row[]>,
		): Promise<readonly Row[]> =>
			this.operations.operation(() => {
				assertActive();
				const failed = (error: unknown): never => {
					const mapped = databaseFailure(error, this.context.signal);

					branch.sqlFailure ??= failure(mapped);
					throw mapped;
				};

				const finish = recordDatabaseQuery(statement.text);

				try {
					const result = Promise.resolve(send()).catch(failed);

					return finish ? result.finally(finish) : result;
				} catch (error) {
					finish?.();

					return failed(error);
				}
			});

		const session: TransactionSession = {
			table: (definition) => registry.table(definition),
			get model() {
				return registry.model;
			},
			dialect: branch.pool.dialect,
			capabilities: branch.pool.capabilities,
			execute: <Row>(input: SqlStatement) => {
				try {
					assertActive();
					const statement = snapshotStatement(input);

					assertBusinessTransactionSql(statement.text);

					const cancel = this.ownership.statementCancellation(this.context.signal);

					return issue(statement, () => branch.raw.execute<Row>(statement, cancel));
				} catch (error) {
					return rejected(error);
				}
			},
			transaction: <T>(work: (tx: TransactionSession) => T | Promise<T>) => {
				try {
					assertActive();

					if (typeof work !== 'function') {
						throw new TypeError('Transaction callback must be a function.');
					}

					if (!branch.pool.capabilities.savepoints) {
						throw new PersistenceError('DATABASE_UNSUPPORTED_CAPABILITY');
					}

					branch.child = true;
					const promise = this.operations.operation(() => this.nested(branch, work));

					// Also release the admission latch if a reserved callback is skipped.
					void promise.then(
						() => {
							branch.child = false;
						},
						() => {
							branch.child = false;
						},
					);

					return promise;
				} catch (error) {
					return rejected(error);
				}
			},
			afterCommit: (work, batch) => {
				assertActive();

				if (typeof work !== 'function') {
					throw new TypeError('After-commit callback must be a function.');
				}

				if (
					batch !== undefined &&
					(!batch ||
						typeof batch.key !== 'object' ||
						batch.key === null ||
						typeof batch.collect !== 'function')
				) {
					throw new TypeError('Invalid after-commit batch.');
				}

				branch.observers.push({
					work,
					batch: batch ? Object.freeze({ key: batch.key, collect: batch.collect }) : undefined,
				});
			},
			requestRollback: () => {
				assertActive();
				branch.rollback = true;
			},
		};

		registry = this.attachRegistry(
			{ transactional: true, session },
			{
				pool: branch.pool,
				branch,
				assertActive,
				run,
				registerRestore: (restore) => {
					assertActive();
					branch.restores.push({ kind: 'restore', restore, consumed: false, outerOnly: false });
				},
				root: () => this.rootSession(branch.pool),
			},
		);

		return { session: Object.freeze(session), issue };
	}

	private async business<T>(
		pool: RawPool,
		raw: RawTransaction,
		work: (tx: TransactionSession) => T | Promise<T>,
		attempt: Attempt<T>,
		opening?: SqlStatement,
	): Promise<Business<T>> {
		const branch: Branch = {
			pool,
			raw,
			phase: 'open',
			child: false,
			rollback: false,
			sqlFailure: null,
			poison: null,
			childFailure: null,
			observers: [],
			restores: attempt.restores,
		};

		attempt.branch = branch;
		try {
			const observation = await this.ownership.joined(
				(task) => {
					try {
						const { session, issue } = this.facade(branch, task);

						const body = opening
							? async (tx: TransactionSession) => {
									const sent = branch.raw.opened;

									const cancel = this.ownership.statementCancellation(this.context.signal);

									await issue(opening, () => sent ?? branch.raw.execute(opening, cancel));

									return work(tx);
								}
							: work;

						return commitRegistration.run(
							(effect) => {
								if (branch.phase === 'terminal') {
									throw new PersistenceError('DATABASE_TRANSACTION_FINISHED');
								}

								session.afterCommit(effect);
							},
							() => runTransactionModels(session, body),
						);
					} finally {
						branch.phase = 'joining';
					}
				},
				(invoke) =>
					this.storage.run(branch, () =>
						runWithTransactionLineage(
							this.ownerForPool(branch.pool),
							() => branch.phase !== 'terminal',
							invoke,
						),
					),
			);

			return Object.freeze({
				kind: 'joined',
				observation,
				requestedRollback: branch.rollback,
				sqlFailure: branch.sqlFailure,
				poisoned: branch.poison !== null,
				childFailure: branch.childFailure,
				observers: Object.freeze([...branch.observers]),
			});
		} catch (error) {
			return Object.freeze({ kind: 'not-admitted', error });
		} finally {
			branch.phase = 'terminal';
		}
	}

	private newAttempt<T>(): Attempt<T> {
		return {
			stage: Object.freeze({ kind: 'callback-not-entered' }),
			nativeFailure: null,
			nativeState: 'idle',
			releaseAcknowledged: false,
			checkoutFailed: false,
			restores: [],
		};
	}

	private async control<T>(
		task: OwnedBoundary,
		attempt: Attempt<T>,
		pool: RawPool,
		native: (
			callback: (raw: RawTransaction) => Promise<Decision<Business<T>>>,
		) => Promise<Terminal<Business<T>> | SavepointTerminal<Business<T>>>,
		work: (tx: TransactionSession) => T | Promise<T>,
		admission?: AbortSignal,
		opening?: SqlStatement,
	): Promise<void> {
		let continuation: Promise<Decision<Business<T>>> | undefined;

		const callback = task.bindNative((raw: RawTransaction) => {
			if (attempt.stage.kind !== 'callback-not-entered') {
				return rejected<Decision<Business<T>>>(new PersistenceError('DATABASE_TRANSACTION_FAILED'));
			}

			attempt.stage = Object.freeze({ kind: 'callback-running' });
			continuation = (async () => {
				try {
					checkSignal(admission);
					const business = await this.business(pool, raw, work, attempt, opening);

					attempt.business = business;
					const decision: Decision<Business<T>> = Object.freeze({
						finish: healthy(business) ? 'commit' : 'rollback',
						result: business,
					});

					attempt.stage = Object.freeze({ kind: 'decided', decision });

					return decision;
				} catch (error) {
					attempt.stage = Object.freeze({ kind: 'callback-failed', error });
					throw error;
				}
			})();
			void continuation.catch(() => {});

			return continuation;
		});

		try {
			attempt.terminal = await native(callback);
			attempt.nativeState = attempt.terminal.nativeState;

			// Native control can fail while an already-entered controller/J still runs.
			if (attempt.terminal.failure || attempt.terminal.data === 'unknown') {
				if (attempt.branch) {
					attempt.branch.poison =
						attempt.terminal.failure ??
						failure(new PersistenceError('DATABASE_TRANSACTION_UNKNOWN'));
				}
			}
		} catch (error) {
			attempt.nativeFailure = failure(error);
			attempt.nativeState = 'unknown';

			if (attempt.branch) {
				attempt.branch.poison = attempt.nativeFailure;
			}
		} finally {
			// This is the ACTUAL native callback continuation, never a waiter race.
			// C additionally joins J automatically through the one kernel tree.
			if (continuation) {
				await continuation.catch(() => {});
			}
		}
	}

	private evidence<T>(attempt: Attempt<T>, joined: Joined<unknown>): unknown[] {
		const errors: unknown[] = [];

		const business = attempt.business;

		if (attempt.preAdmissionFailure) {
			errors.push(attempt.preAdmissionFailure.error);
		}

		if (business?.kind === 'not-admitted') {
			errors.push(business.error);
		} else if (
			business?.kind === 'joined' &&
			business.observation.invoked &&
			!business.observation.body.ok
		) {
			errors.push(business.observation.body.error);
		}

		if (business?.kind === 'joined' && business.childFailure) {
			errors.push(business.childFailure.error);
		}

		if (attempt.stage.kind === 'callback-failed') {
			errors.push(attempt.stage.error);
		}

		const phases: readonly ControlEvidence[] = attempt.terminal?.phases ?? [];

		const failedPhases = phases.filter((phase) => phase.failure !== null);

		for (const phase of failedPhases) {
			if (phase.failure) {
				errors.push(phase.failure.error);
			}
		}

		// Terminal.failure summarizes its phase/stage evidence, not another occurrence.
		if (
			attempt.terminal?.failure &&
			failedPhases.length === 0 &&
			attempt.stage.kind !== 'callback-failed'
		) {
			errors.push(attempt.terminal.failure.error);
		}

		if (attempt.nativeFailure) {
			errors.push(attempt.nativeFailure.error);
		}

		for (const occurrence of joined.strict) {
			errors.push(occurrence.error);
		}

		return errors;
	}

	/**
	 * A transaction that left nothing behind and failed only because one of its signals stopped it
	 * rejects with that signal's reason, like the statement or the pool wait it stopped.
	 */
	private throwIfStopped(
		errors: readonly unknown[],
		signals: readonly (AbortSignal | undefined)[],
	): void {
		for (const signal of signals) {
			if (signal?.aborted && errors.every((error) => error === signal.reason)) {
				throw signal.reason;
			}
		}
	}

	private result<T>(
		attempt: Attempt<T>,
		joined: Joined<unknown>,
		nested: boolean,
		admission?: AbortSignal,
	): T {
		const signals = [this.context.signal, admission];

		const terminal = attempt.terminal;

		const business = attempt.business;

		const result = actualResult(business);

		const data: DataDisposition =
			terminal?.data === 'released'
				? 'unknown'
				: (terminal?.data ??
					(attempt.checkoutFailed ||
					(attempt.stage.kind === 'callback-not-entered' && !attempt.nativeFailure)
						? 'not-started'
						: 'unknown'));

		const errors = this.evidence(attempt, joined);

		if (!joined.body.ok && joined.invoked) {
			errors.push(joined.body.error);
		}

		const intendedRollback = business?.kind === 'joined' && business.requestedRollback;

		const sqlFailure = business?.kind === 'joined' ? business.sqlFailure : null;

		const acknowledged = nested ? terminal?.data === 'released' : terminal?.data === 'committed';

		const rolledBack = terminal?.data === 'rolled-back';

		if (
			!errors.length &&
			!joined.strictFailed &&
			!joined.retained &&
			result?.ok &&
			((acknowledged && business !== undefined && healthy(business)) ||
				(rolledBack && intendedRollback && !sqlFailure))
		) {
			return result.value;
		}

		if (
			rolledBack &&
			result &&
			!result.ok &&
			errors.length === 1 &&
			!joined.strictFailed &&
			!joined.retained
		) {
			throw result.error;
		}

		if (
			rolledBack &&
			attempt.stage.kind === 'callback-failed' &&
			errors.length === 1 &&
			!joined.strictFailed &&
			!joined.retained
		) {
			throw attempt.stage.error;
		}

		if (data === 'not-started' || data === 'rolled-back') {
			this.throwIfStopped(sqlFailure ? [...errors, sqlFailure.error] : errors, signals);
		}

		const options = {
			data,
			...(result ? { result } : {}),
			...(errors.length ? { cause: summary(errors) } : {}),
		};

		if (data === 'unknown') {
			throw new PersistenceError('DATABASE_TRANSACTION_UNKNOWN', options);
		}

		if (rolledBack && result?.ok && sqlFailure && errors.length === 0) {
			throw new PersistenceError('DATABASE_TRANSACTION_ROLLBACK_ONLY', {
				...options,
				cause: sqlFailure.error,
			});
		}

		throw new PersistenceError('DATABASE_TRANSACTION_FAILED', options);
	}

	private markUnknown(entries: RestoreHistory[]): void {
		for (const entry of entries) {
			if (entry.kind === 'child') {
				this.markUnknown(entry.entries);
			} else {
				entry.outerOnly = true;
			}
		}
	}

	private async restoreHistory(
		task: OwnedBoundary,
		entries: RestoreHistory[],
		outer: boolean,
	): Promise<void> {
		// Newest first. Entries are only added while the attempt runs, never during replay.
		for (const entry of [...entries].reverse()) {
			if (entry.kind === 'child') {
				await this.restoreHistory(task, entry.entries, outer);
			} else if (!entry.consumed && (outer || !entry.outerOnly)) {
				entry.consumed = true;
				await task.finalize(() => {
					entry.restore();

					return undefined;
				});
			}
		}
	}

	private async nested<T>(
		parent: Branch,
		work: (tx: TransactionSession) => T | Promise<T>,
	): Promise<T> {
		const attempt = this.newAttempt<T>();

		parent.restores.push({ kind: 'child', entries: attempt.restores });
		const joined = await this.ownership.joined(async (task) => {
			await this.control(
				task,
				attempt,
				parent.pool,
				(callback) => parent.raw.savepoint(callback),
				work,
			);

			if (attempt.terminal?.data === 'rolled-back') {
				await this.restoreHistory(task, attempt.restores, false);
			} else if (attempt.terminal?.data !== 'released') {
				this.markUnknown(attempt.restores);
			}
		});

		const unsafe =
			!attempt.terminal ||
			(attempt.terminal.data !== 'released' && attempt.terminal.data !== 'rolled-back') ||
			attempt.nativeFailure !== null;

		if (unsafe) {
			parent.poison = failure(new PersistenceError('DATABASE_TRANSACTION_UNKNOWN'));
		}

		if (
			attempt.terminal?.data === 'released' &&
			attempt.business?.kind === 'joined' &&
			healthy(attempt.business) &&
			!joined.strictFailed &&
			!joined.retained
		) {
			for (const observer of attempt.business.observers) {
				parent.observers.push(observer);
			}
		}

		try {
			return this.result(attempt, joined, true);
		} catch (error) {
			if (unsafe && !joined.strictFailed) {
				parent.childFailure ??= failure(error);
			}

			throw error;
		}
	}

	private async runObservers<T>(business: Extract<Business<T>, { kind: 'joined' }>): Promise<void> {
		const observers = business.observers;

		const failures: { position: number; cause: unknown }[] = [];

		let index = 0;

		for (let current = observers[index]; current; current = observers[++index]) {
			const position = index + 1;

			const observer = current;

			const collected = [observer];

			if (observer.batch) {
				let next = observers[index + 1];

				while (next?.batch?.key === observer.batch.key) {
					collected.push(next);
					index++;
					next = observers[index + 1];
				}
			}

			let observed: Joined<void>;

			try {
				observed = await this.ownership.joined(
					async () => {
						const identity = Object.freeze({});

						for (const entry of collected) {
							entry.batch?.collect(identity);
						}

						await observer.work();
					},
					(invoke) => this.storage.run(undefined, invoke),
				);
			} catch (error) {
				failures.push({ position, cause: error });
				continue;
			}

			if (!observed.body.ok || observed.strictFailed || observed.retained) {
				const errors: unknown[] = [];

				if (observed.invoked && !observed.body.ok) {
					errors.push(observed.body.error);
				}

				for (const item of observed.strict) {
					errors.push(item.error);
				}

				failures.push({ position, cause: summary(errors) });
			}
		}

		if (failures.length) {
			const error = new PersistenceError('DATABASE_POST_COMMIT_FAILED', {
				data: 'committed',
				result: actualResult(business),
				cause: summary(failures.map((failure) => failure.cause)),
			});

			Object.defineProperty(error, 'failedObservers', {
				value: Object.freeze(failures.map((failure) => Object.freeze(failure))),
			});
			throw error;
		}
	}

	run<T>(
		pool: RawPool,
		work: (tx: TransactionSession) => T | Promise<T>,
		options: TransactionOptions = {},
		first?: SqlStatement,
	): Promise<T> {
		try {
			this.assertOutside();

			if (typeof work !== 'function') {
				throw new TypeError('Transaction callback must be a function.');
			}

			const settings = snapshotTransactionOptions(options);

			const opening = first === undefined ? undefined : snapshotStatement(first);

			if (
				(settings.acquisitionSignal !== undefined && !pool.capabilities.cancellableCheckout) ||
				(settings.acquisitionMetrics !== undefined && !pool.capabilities.observableCheckout)
			) {
				throw new PersistenceError('DATABASE_UNSUPPORTED_CAPABILITY');
			}

			checkSignal(settings.acquisitionSignal);
			const admission = settings.acquisitionSignal;

			const checkout = Object.freeze({
				...(pool.capabilities.cancellableCheckout
					? { signal: admission ?? this.context.signal }
					: {}),
				...(settings.acquisitionMetrics !== undefined
					? { metrics: settings.acquisitionMetrics }
					: {}),
			});

			return this.operations.operation(async () => {
				const attempt = this.newAttempt<T>();

				const joined = await this.ownership.joined(async (task) => {
					let pin: RawPin;

					let opened = false;

					try {
						pin = await task.acquire({
							name: 'database.transaction.pin',
							open: () => {
								opened = true;

								return pool.checkout(checkout);
							},
							close: async (owned) => {
								const ack = await (attempt.nativeState === 'idle'
									? owned.release()
									: owned.discard());

								if (!ack.ok) {
									throw ack.error;
								}

								attempt.releaseAcknowledged = true;
							},
						});
					} catch (error) {
						// The admitted acquisition's exact error is already C's private strict occurrence.
						attempt.checkoutFailed = true;

						if (!opened) {
							attempt.preAdmissionFailure = failure(error);
						}

						return;
					}
					await this.control(
						task,
						attempt,
						pool,
						(callback) =>
							pin.begin(
								callback,
								settings,
								opening,
								this.ownership.statementCancellation(this.context.signal),
							),
						work,
						admission,
						opening,
					);

					if (attempt.terminal?.data === 'rolled-back') {
						await this.restoreHistory(task, attempt.restores, true);
					}
				});

				const value = this.result(attempt, joined, false, admission);

				if (
					attempt.terminal?.data === 'committed' &&
					attempt.releaseAcknowledged &&
					attempt.business?.kind === 'joined' &&
					attempt.business.observers.length > 0
				) {
					const business = attempt.business;

					await this.ownership.afterCommit(() => this.runObservers(business));
				}

				return value;
			});
		} catch (error) {
			return rejected(error);
		}
	}
}

export type { AfterCommitBatch, TransactionSession };
export { snapshotStatement, TransactionRuntime };
