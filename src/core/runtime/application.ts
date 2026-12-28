import { AsyncLocalStorage } from 'node:async_hooks';

import type {
	Application,
	ApplicationDiagnostic,
	ApplicationPhase,
	ApplicationSnapshot,
	BootDisposition,
	CleanupContext,
	CleanupDisposition,
	CommandScope,
	CompletionResult,
	ExecutionContext,
	ExecutionEnvelope,
	ExecutionOptions,
	ProviderDefinition,
	ProviderScope,
	ResourceSpec,
	RuntimeDefinition,
	StopResult,
} from '../contracts/application';
import { ServiceContainer } from '../contracts/container';
import { CORE_EXECUTION_CONTEXT_TOKEN } from '../contracts/executionContext';
import {
	CORE_EXECUTION_OPERATIONS_TOKEN,
	type ExecutionOperations,
} from '../contracts/executionOperations';
import {
	CORE_EXECUTION_OWNERSHIP_TOKEN,
	type Joined,
	type OwnedBoundary,
	type OwnedExecution,
	type OwnedInvocation,
} from '../contracts/executionOwnership';
import { bindExecutionServices, markFrameworkAuthority } from '../contracts/handlerScope';
import { assertServicePayload, type NonPromisePayload } from '../contracts/services';
import type { ServiceToken } from '../contracts/token';

import { type Definition, normalize } from './applicationDefinition';
import { type Deferred, deferred, leasedOperation, observed } from './applicationPromises';
import {
	type NormalizedEnvelope,
	normalizeExecutionEnvelope,
	ownExecutionContext,
	readDrainOnStop,
} from './executionContext';
import {
	completeExecution,
	settleExecutionTasks,
	type Settlement,
	type TaskResources,
} from './executionTasks';
import { bindModelScope, modelScopeSuppressed, withoutModelScope } from './modelScope';
import { EMPTY_RESOURCE_RESULT, type ResourceGroup, ResourceJournal } from './resourceJournal';

/** A provider or transport together with the resource group that owns its acquisitions. */
type ProviderOwner = {
	readonly provider: ProviderDefinition;
	readonly group: ResourceGroup;
};

type TaskLifetime = {
	readonly context: ExecutionContext;
	readonly committed: ReturnType<typeof ownExecutionContext> | undefined;
};

type CallingApplication = {
	readonly lease: { readonly active: boolean };
	readonly application: object;
	readonly resume: ReturnType<typeof AsyncLocalStorage.snapshot>;
	readonly caller: CallingApplication | undefined;
};

type TaskFrame = TaskLifetime & {
	readonly caller: CallingApplication | undefined;
	readonly application: object;
	readonly lease: { active: boolean };
	readonly operation: ExecutionOperations['operation'];
	readonly joined: OwnedExecution['joined'];
	readonly path: readonly symbol[];
};

// One currently executing frame across applications. A nested application suspends
// the caller's authority until control returns, even while its caller's lease is live.
const taskStorage = new AsyncLocalStorage<TaskFrame | TaskLifetime | undefined>();

class ApplicationStateError extends Error {
	constructor(
		readonly code: string,
		readonly applicationId: string,
	) {
		super(code);
	}
}

const postCommitSignals = new WeakSet<AbortSignal>();

// One function for every execution, so that giving it to each allocates nothing.
const statementCancellation = (signal: AbortSignal): AbortSignal | undefined =>
	postCommitSignals.has(signal) ? undefined : signal;

class OwnedApplication implements Application {
	readonly id = crypto.randomUUID();
	readonly completion: Promise<CompletionResult>;
	private readonly completed = deferred<CompletionResult>();
	private readonly cancellation = new AbortController();
	private readonly cleanupCancellation = new AbortController();
	private readonly cancelled = new ApplicationStateError('APPLICATION_START_CANCELLED', this.id);
	private readonly journal: ResourceJournal;
	private readonly providerOwners: readonly ProviderOwner[];
	private readonly transportOwners: readonly ProviderOwner[];
	private readonly commands = new Set<{ kind: ExecutionEnvelope['kind']; name?: string }>();
	private readonly services = new ServiceContainer();
	private readonly diagnostics: ApplicationDiagnostic[] = [];
	private changed?: Deferred<void>;
	private phase: ApplicationPhase = 'constructed';
	private boot: BootDisposition = 'not-started';
	private cleanup: CleanupDisposition = 'not-required';
	private snapshot: ApplicationSnapshot | undefined;
	private startup?: Deferred<void>;
	private terminalStartup?: Promise<void>;
	private stopping?: Deferred<StopResult>;
	private startupRunning = false;
	private stopTimer?: ReturnType<typeof setTimeout>;
	private timedOut = false;
	private hasPrimary = false;
	private primary: unknown;

	constructor(private readonly definition: Definition) {
		this.completion = this.completed.promise;
		const keyed = (provider: ProviderDefinition) => ({ provider, key: Symbol() });

		const providerKeyed = definition.providers.map(keyed);

		const transportKeyed = definition.transports.map(keyed);

		const managedKeys = definition.services.resourceGroups.map((group) => group.key);

		const providerKeysOnly = providerKeyed.map(({ key }) => key);

		const owner = (
			{ provider, key }: { provider: ProviderDefinition; key: symbol },
			transport: boolean,
		): ProviderOwner => ({
			provider,
			group: Object.freeze({
				key,
				name: provider.name,
				requires: Object.freeze([...managedKeys, ...(transport ? providerKeysOnly : [])]),
			}),
		});

		this.providerOwners = providerKeyed.map((item) => owner(item, false));
		this.transportOwners = transportKeyed.map((item) => owner(item, true));

		const groups = Object.freeze([
			...definition.services.resourceGroups,
			...this.providerOwners.map(({ group }) => group),
			...this.transportOwners.map(({ group }) => group),
		]);

		this.journal = new ResourceJournal(groups, {
			record: (diagnostic) => this.diagnostics.push(diagnostic),
			changed: () => this.publish(),
		});
	}

	get state(): ApplicationSnapshot {
		this.snapshot ??= this.makeSnapshot();

		return this.snapshot;
	}

	start(): Promise<void> {
		if (this.phase === 'stopping' || this.phase === 'stopped' || this.phase === 'failed') {
			this.terminalStartup ??= observed(
				Promise.reject(new ApplicationStateError('APPLICATION_TERMINAL', this.id)),
			);

			return this.terminalStartup;
		}

		if (this.startup) {
			return this.startup.promise;
		}

		this.startup = deferred<void>();
		observed(this.startup.promise);
		this.phase = 'starting';
		this.boot = 'pending';
		this.cleanup = 'open';
		this.startupRunning = true;
		this.publish();
		// The promise and state already exist when synchronous or reentrant user work runs.
		void Promise.resolve().then(() => this.withoutTask(() => this.startProviders()));

		return this.startup.promise;
	}

	private withoutTask<T>(work: () => T): T {
		return withoutModelScope(() => taskStorage.run(undefined, work));
	}

	stop(options: { readonly reason?: string } = {}): Promise<StopResult> {
		return this.withoutTask(() =>
			this.beginStop(options.reason ?? 'shutdown', this.definition.shutdownTimeoutMs),
		);
	}

	run<T>(work: (scope: CommandScope) => T | Promise<T>): Promise<T>;
	run<T>(
		envelope: ExecutionEnvelope,
		work: (scope: CommandScope) => T | Promise<T>,
		options?: ExecutionOptions,
	): Promise<T>;
	run<T>(
		input: ExecutionEnvelope | ((scope: CommandScope) => T | Promise<T>),
		callback?: (scope: CommandScope) => T | Promise<T>,
		options?: ExecutionOptions,
	): Promise<T> {
		const current = taskStorage.getStore();

		// Keep a return path for explicitly bound operations only. Never expose the
		// caller's frame to the nested application or to its session checks.
		const caller =
			current && 'lease' in current && current.application !== this
				? {
						application: current.application,
						lease: current.lease,
						resume: AsyncLocalStorage.snapshot(),
						caller: current.caller,
					}
				: undefined;

		// The lifetime of a calling request of this application, while its task runs. A worker
		// gets none: its loop would take new work for as long as it could start it.
		const held =
			current &&
			'lease' in current &&
			current.application === this &&
			current.lease.active &&
			current.context.kind === 'request'
				? current.context.signal
				: undefined;

		return this.withoutTask(() => {
			if (this.phase !== 'ready' && !(this.phase === 'stopping' && held)) {
				return observed(
					Promise.reject(new ApplicationStateError('APPLICATION_NOT_READY', this.id)),
				);
			}

			let envelope: NormalizedEnvelope;

			let work: (scope: CommandScope) => T | Promise<T>;

			let drainOnStop: boolean;

			let lifetime: AbortSignal;

			try {
				const candidate = typeof input === 'function' && callback === undefined ? input : callback;

				if (typeof candidate !== 'function') {
					throw new TypeError('Execution callback must be a function.');
				}

				work = candidate;
				envelope = normalizeExecutionEnvelope(
					typeof input === 'function' && callback === undefined ? { kind: 'command' } : input,
				);
				drainOnStop = readDrainOnStop(options) || envelope.kind === 'request';

				// Reflection during normalization can synchronously reenter application.stop().
				lifetime = this.admit(held, drainOnStop);
			} catch (error) {
				return observed(Promise.reject(error));
			}
			// Reserve the entire initialization and callback attempt before any user factory runs.
			const label =
				envelope.kind === 'request'
					? envelope.metadata?.routeTemplate
					: envelope.kind === 'job'
						? envelope.metadata?.jobName
						: undefined;

			const reservation = {
				kind: envelope.kind,
				...(typeof label === 'string' && /^[a-zA-Z0-9_/:.*-]{1,160}$/.test(label)
					? { name: label }
					: {}),
			};

			// Reserve by identity before execute can reenter stop(). Observe the real
			// execution promise directly, including rejected and unawaited commands.
			this.commands.add(reservation);
			const result = this.execute(envelope, work, drainOnStop, caller, lifetime);

			const settled = () => {
				this.commands.delete(reservation);
				this.publish();
			};

			void result.then(settled, settled);

			return result;
		});
	}

	/**
	 * The signal that ends new work. While the application stops, only work that a stop waits
	 * for may be started, by a request the stop is still waiting for.
	 */
	private admit(held: AbortSignal | undefined, drainOnStop: boolean): AbortSignal {
		if (this.phase === 'ready' && !this.cancellation.signal.aborted) {
			return this.cancellation.signal;
		}

		if (this.phase === 'stopping' && drainOnStop && held && !held.aborted) {
			return this.cleanupCancellation.signal;
		}

		throw new ApplicationStateError('APPLICATION_NOT_READY', this.id);
	}

	private async execute<T>(
		envelope: NormalizedEnvelope,
		work: (scope: CommandScope) => T | Promise<T>,
		drainOnStop: boolean,
		caller: CallingApplication | undefined,
		admitted: AbortSignal,
	): Promise<T> {
		const owner = ownExecutionContext(envelope, this.id, admitted);

		try {
			// Only the observer subtree switches lifetimes. Concurrent work and native
			// continuations bound to a different frame retain their own cancellation.
			const committed = () => {
				const frame = taskStorage.getStore();

				return frame?.context === context ? frame.committed : undefined;
			};

			const check = () => (committed() ?? owner).check();

			const currentContext = (): ExecutionContext => (committed() ?? owner).context;

			const context: ExecutionContext = Object.freeze({
				...owner.context,
				get signal() {
					return currentContext().signal;
				},
				get deadlineAtMs() {
					return currentContext().deadlineAtMs;
				},
			});

			if (admitted.aborted) {
				throw new ApplicationStateError('APPLICATION_NOT_READY', this.id);
			}

			owner.check();
			const services = new ServiceContainer(this.services);

			services.set(CORE_EXECUTION_CONTEXT_TOKEN, context);
			const identityFrame = (): TaskFrame => {
				const frame = taskStorage.getStore();

				if (
					!frame ||
					!('lease' in frame) ||
					frame.application !== this ||
					frame.context !== context ||
					!frame.lease.active
				) {
					throw new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id);
				}

				return frame;
			};

			const activeFrame = (): TaskFrame => {
				const frame = identityFrame();

				check();

				return frame;
			};

			bindExecutionServices(context, (token) => {
				activeFrame();

				return services.resolve(token);
			});

			const operations: ExecutionOperations = Object.freeze({
				assertActive: () => {
					activeFrame();
				},
				operation: <T>(work: () => T | Promise<T>): Promise<T> => {
					try {
						const current = taskStorage.getStore();

						if (
							current &&
							'lease' in current &&
							current.lease.active &&
							current.application !== this
						) {
							for (let parent = current.caller; parent?.lease.active; parent = parent.caller) {
								if (parent.application === this) {
									return parent.resume(() => {
										const enter = () => activeFrame().operation(work);

										// Discard implicit selection without lifting an identifier policy.
										return modelScopeSuppressed() ? enter() : withoutModelScope(enter);
									});
								}
							}
						}

						return activeFrame().operation(work);
					} catch (error) {
						return observed(Promise.reject(error));
					}
				},
			});

			services.set(CORE_EXECUTION_OPERATIONS_TOKEN, markFrameworkAuthority(operations));
			const ownership: OwnedExecution = Object.freeze({
				afterCommit: async (work: () => Promise<void>) => {
					const frame = identityFrame();

					if (frame.committed) {
						return withoutModelScope(work);
					}

					const lifetime = ownExecutionContext(
						{
							...envelope,
							signal: undefined,
							deadlineAtMs: Date.now() + this.definition.postCommitTimeoutMs,
						},
						this.id,
						drainOnStop ? this.cleanupCancellation.signal : this.cancellation.signal,
						context.executionId,
						() =>
							this.definition.logger.warn('Post-commit observers exceeded their deadline.', {
								applicationId: this.id,
								executionId: context.executionId,
							}),
					);

					postCommitSignals.add(lifetime.context.signal);

					try {
						await taskStorage.run({ ...frame, committed: lifetime }, () => withoutModelScope(work));
					} finally {
						lifetime.refreshDeadline();
						lifetime.dispose();
					}
				},
				statementCancellation,
				joined: <T>(
					work: (task: OwnedBoundary) => T | Promise<T>,
					enter?: OwnedInvocation,
				): Promise<Joined<T>> => {
					try {
						return activeFrame().joined(work, enter);
					} catch (error) {
						return observed(Promise.reject(error));
					}
				},
			});

			services.set(CORE_EXECUTION_OWNERSHIP_TOKEN, markFrameworkAuthority(ownership));
			// A task needs a journal group only when it acquires a resource or creates
			// a child. Keep the parent edge even if the child is the only resource owner.
			let executionResources: ReturnType<ResourceJournal['createExecutionResources']> | undefined;

			const resourcesForExecution = () =>
				(executionResources ??= this.journal.createExecutionResources(
					this.definition.services.executionResourceTemplates,
				));

			let initialization: { readonly ok: true } | { readonly ok: false; readonly error: unknown };

			try {
				await this.definition.services.startExecution(services, context.signal, owner.check, {
					acquire: <T>(
						template: ResourceGroup,
						spec: ResourceSpec<T>,
						signal: AbortSignal,
						validate?: (value: T) => void,
						check?: () => void,
					) => resourcesForExecution().acquire(template, spec, signal, validate, check),
				});
				owner.check();
				initialization = { ok: true };
			} catch (error) {
				initialization = { ok: false, error };
			}
			// A group is registered at the first acquisition at or below its task, so a task that
			// owns nothing costs the journal nothing.
			const taskResources = (parent?: () => ResourceGroup): TaskResources => {
				let current: ResourceGroup | undefined;

				const group = () =>
					(current ??= parent
						? this.journal.createTaskGroup(parent())
						: resourcesForExecution().createRootTaskGroup());

				return Object.freeze({
					acquire: <T>(spec: ResourceSpec<T> & NonPromisePayload<T>) =>
						this.journal.acquire(group(), spec, context.signal, assertServicePayload, check),
					child: () => taskResources(group),
					seal: () => {
						if (current) {
							this.journal.sealGroup(current);
						}
					},
					finalize: () => {
						const acquired = current;

						return acquired
							? this.withoutTask(() =>
									this.journal.finalizeGroup(
										acquired,
										Object.freeze({
											signal: this.cleanupCancellation.signal,
											reason: 'task-complete',
										}),
									),
								)
							: undefined;
					},
				});
			};

			const callbacks: Settlement<T> = initialization.ok
				? await settleExecutionTasks(
						(scope) => {
							if (drainOnStop) {
								owner.admit(this.cleanupCancellation.signal);
							}

							return work(scope);
						},
						check,
						(body, spawn, resources, dispatch) => {
							const lease = { active: true };

							const frame: TaskFrame = Object.freeze({
								caller,
								application: this,
								context,
								committed: committed(),
								lease,
								operation: dispatch.operation,
								joined: dispatch.joined,
								path: dispatch.path,
							});

							// A captured scope admits siblings on its own task, outside the
							// observer join. Never lend them a temporary commit lifetime.
							const withinScope = <T>(work: () => T) =>
								frame.committed === committed()
									? work()
									: taskStorage.run({ context, committed: frame.committed }, work);

							const scope: CommandScope = Object.freeze({
								applicationId: this.id,
								config: this.definition.config,
								context,
								get signal() {
									const lifetime = frame.committed ?? owner;

									lifetime.refreshDeadline();

									return lifetime.context.signal;
								},
								resolve: <T>(token: ServiceToken<T>): T => {
									if (!lease.active) {
										throw new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id);
									}

									return services.resolve(token);
								},
								acquire: <T>(spec: ResourceSpec<T> & NonPromisePayload<T>): Promise<T> => {
									try {
										if (!lease.active) {
											throw new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id);
										}

										return withinScope(() => {
											check();

											return resources.acquire(spec);
										});
									} catch (error) {
										return observed(Promise.reject(error));
									}
								},
								spawn: <T>(childWork: (scope: CommandScope) => T | Promise<T>) => {
									if (!lease.active) {
										return observed(
											Promise.reject(
												new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id),
											),
										);
									}

									return withinScope(() => spawn(childWork));
								},
							});

							const requireDirect = (): void => {
								if (activeFrame() !== frame) {
									throw new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id);
								}
							};

							// Only joined tasks expose a boundary. Ordinary request scopes never construct one.
							const boundary = (): OwnedBoundary =>
								Object.freeze({
									finalize: (work: () => undefined): Promise<Joined<void>> => {
										try {
											// Exact direct admission remains required even after cancellation.
											if (identityFrame() !== frame) {
												throw new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id);
											}

											return dispatch.finalize(work);
										} catch (error) {
											return observed(Promise.reject(error));
										}
									},
									acquire: <T>(spec: ResourceSpec<T> & NonPromisePayload<T>): Promise<T> => {
										try {
											requireDirect();

											return resources.acquire(spec);
										} catch (error) {
											return observed(Promise.reject(error));
										}
									},
									assertWithin: () => {
										const current = activeFrame();

										// A live descendant remains authorized after this boundary's body lease closes.
										if (!current.path.includes(dispatch.nodeKey)) {
											throw new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id);
										}
									},
									bindNative: <A extends readonly unknown[], R>(
										work: (...args: A) => Promise<R>,
									) => {
										requireDirect();

										if (typeof work !== 'function') {
											throw new TypeError('Native continuation must be a function.');
										}

										return bindModelScope((...args: A): Promise<R> => {
											try {
												// Explicit native delivery restores this exact live owner, even from
												// an unrelated delivery frame. It never chooses an ambient owner.
												if (!lease.active) {
													throw new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id);
												}

												return taskStorage.run(frame, () => {
													check();

													return observed(work(...args));
												});
											} catch (error) {
												return observed(Promise.reject(error));
											}
										});
									},
								});

							const bodyOperation = leasedOperation(
								() => body(scope, boundary),
								() => {
									lease.active = false;
									resources.seal();
								},
							);

							return {
								promise: bodyOperation.promise,
								// Include reflection and native thenable assimilation, not only body(scope).
								invoke: () =>
									taskStorage.run(dispatch.bookkeeping ? undefined : frame, () => {
										if (!dispatch.enter) {
											return bodyOperation.invoke();
										}

										let started = false;

										let open = true;

										const protocolError = () =>
											new Error('Owned invocation must run synchronously exactly once.');

										const invoke = () => {
											if (!open) {
												throw protocolError();
											}

											if (started) {
												const error = protocolError();

												dispatch.entryFailed(error);
												throw error;
											}

											started = true;

											return bodyOperation.invoke();
										};

										try {
											dispatch.enter(invoke);

											if (!started) {
												bodyOperation.fail(protocolError());
											}
										} catch (error) {
											if (started) {
												dispatch.entryFailed(error);
											} else {
												bodyOperation.fail(error);
											}
										} finally {
											open = false;
										}
									}),
							};
						},
						taskResources(),
						// Retain the lifetime while clearing the parent body authority.
						(work) => taskStorage.run({ context, committed: committed() }, work),
					)
				: {
						invoked: false,
						retained: false,
						body: { ok: false, error: initialization.error },
						failures: [],
					};

			if (initialization.ok && !executionResources) {
				return completeExecution(callbacks, context.signal);
			}

			const bindings = await this.withoutTask(
				() =>
					executionResources?.finalize(
						Object.freeze({
							signal: this.cleanupCancellation.signal,
							reason: 'execution-complete',
						}),
					) ?? EMPTY_RESOURCE_RESULT,
			);

			const failures: unknown[] = [];

			// Initialization is sequential, one acquire per binding, stopping at first failure.
			// Its propagated acquire rejection is already represented by the binding ledger.
			// Parallel/recovering initialization would require a new provenance contract.
			if (!initialization.ok && bindings.acquisitionFailures.length === 0) {
				failures.push(initialization.error);
			}

			for (const failure of bindings.acquisitionFailures) {
				failures.push(failure);
			}

			for (const failure of callbacks.failures) {
				failures.push(failure);
			}

			for (const failure of bindings.cleanupFailures) {
				failures.push(failure);
			}

			return completeExecution({ ...callbacks, failures }, context.signal);
		} finally {
			owner.dispose();
		}
	}

	private async startProviders(): Promise<void> {
		try {
			await this.definition.services.start(this.services, this.cancellation.signal, {
				acquire: <T>(
					group: ResourceGroup,
					spec: ResourceSpec<T>,
					signal: AbortSignal,
					validate?: (value: T) => void,
				) => this.journal.acquire(group, spec, signal, validate),
			});
			const hooks = [
				...this.providerOwners.map(({ provider, group }) => ({ group, hook: provider.setup })),
				...this.providerOwners.flatMap(({ provider, group }) =>
					provider.boot ? [{ group, hook: provider.boot }] : [],
				),
				...this.transportOwners.flatMap(({ provider, group }) => [
					{ group, hook: provider.setup },
					...(provider.boot ? [{ group, hook: provider.boot }] : []),
				]),
			];

			for (const { group, hook } of hooks) {
				if (this.cancellation.signal.aborted) {
					throw this.cancelled;
				}

				let active = true;

				const acquisitions: Promise<unknown>[] = [];

				const scope: ProviderScope = Object.freeze({
					applicationId: this.id,
					config: this.definition.config,
					signal: this.cancellation.signal,
					services: this.services,
					resolve: <T>(token: ServiceToken<T>): T => {
						if (!active) {
							throw new ApplicationStateError('APPLICATION_SCOPE_EXPIRED', this.id);
						}

						return this.services.resolve(token);
					},
					acquire: <T>(spec: ResourceSpec<T>): Promise<T> => {
						if (!active || this.cancellation.signal.aborted) {
							return observed(Promise.reject(this.cancelled));
						}

						const result = this.journal.acquire(group, spec, this.cancellation.signal);

						acquisitions.push(result);

						return result;
					},
				});

				const operation = leasedOperation(
					() => hook(scope),
					() => {
						active = false;
					},
				);

				operation.invoke();
				await operation.promise;
				// Even an unawaited acquisition remains part of this owner's startup attempt.
				for (const acquisition of acquisitions) {
					await acquisition;
				}
			}

			if (this.cancellation.signal.aborted) {
				throw this.cancelled;
			}

			this.phase = 'ready';
			this.boot = 'ready';
			this.publish();
			this.startup?.resolve();
		} catch (error) {
			if (error !== this.cancelled) {
				this.recordPrimary(error);
				this.boot = 'failed';
			}

			this.beginStop('startup-failed', this.definition.shutdownTimeoutMs);
		} finally {
			this.startupRunning = false;
			this.publish();
		}
	}

	private beginStop(reason: string, timeoutMs: number): Promise<StopResult> {
		if (this.stopping) {
			return this.stopping.promise;
		}

		this.stopping = deferred<StopResult>();
		this.phase = 'stopping';

		if (this.boot === 'pending' || this.boot === 'not-started') {
			this.boot = 'cancelled';
		}

		this.cleanup = 'pending';
		const context = Object.freeze({ signal: this.cleanupCancellation.signal, reason });

		this.publish();
		this.stopTimer = setTimeout(() => {
			this.timedOut = true;
			this.definition.logger.warn('Application shutdown deadline exceeded.', {
				activeCount: String(this.commands.size),
				active: [...this.commands.values()]
					.slice(0, 25)
					.map(({ kind, name }) => (name ? `${kind} ${name}` : kind))
					.join(', '),
			});
			this.cleanupCancellation.abort(
				new ApplicationStateError('APPLICATION_CLEANUP_DEADLINE', this.id),
			);
			this.stopping?.resolve(this.result());
			this.rejectStartup();
		}, timeoutMs);
		// Cache stop and schedule its owner before abort listeners can reenter the handle.
		void Promise.resolve().then(() => this.withoutTask(() => this.finishCleanup(context)));
		this.cancellation.abort(this.cancelled);

		return this.stopping.promise;
	}

	private nextChange(): Promise<void> {
		this.changed ??= deferred<void>();

		return this.changed.promise;
	}

	private async finishCleanup(context: CleanupContext): Promise<void> {
		let unsafe = false;

		// New outcomes from already-reserved acquisitions can still add a producer.
		for (;;) {
			const changed = this.nextChange();

			if (!(await this.journal.scanStop(context))) {
				unsafe = true;
			}

			const view = this.journal.view();

			if (view.unsafe) {
				unsafe = true;
			}

			if (!this.startupRunning && view.pendingAcquisitions.length === 0 && !view.unstopped) {
				break;
			}

			await changed;
		}

		if (!(await this.journal.drain(context))) {
			unsafe = true;
		}

		while (this.commands.size > 0) {
			await this.nextChange();
		}

		if (this.journal.view().unsafe) {
			unsafe = true;
		}

		if (!unsafe) {
			await this.journal.flushAndClose(context);
		}

		const retained = this.journal.view().retainedResources.length > 0;

		const failed = unsafe || retained || this.diagnostics.some((item) => item.kind === 'cleanup');

		this.cleanup = failed ? 'failed' : 'clean';
		this.phase = this.boot === 'failed' || failed ? 'failed' : 'stopped';
		clearTimeout(this.stopTimer);
		this.publish();
		const result = this.result();

		this.stopping?.resolve(result);
		this.completed.resolve(result);
		this.rejectStartup();
	}

	private recordPrimary(error: unknown): void {
		if (!this.hasPrimary) {
			this.hasPrimary = true;
			this.primary = error;
		}

		this.diagnostics.push(
			Object.freeze({ kind: 'startup', code: 'APPLICATION_START_FAILED', error }),
		);
	}

	private rejectStartup(): void {
		if (!this.startup || this.boot === 'ready') {
			return;
		}

		const primary = this.hasPrimary ? this.primary : this.cancelled;

		const cleanupErrors = this.diagnostics
			.filter((item) => item.kind === 'cleanup')
			.map((item) => item.error);

		this.startup.reject(
			cleanupErrors.length > 0
				? new AggregateError(
						[primary, ...cleanupErrors],
						'Application startup and cleanup failed.',
						{
							cause: primary,
						},
					)
				: primary,
		);
	}

	private result(): StopResult {
		return Object.freeze({
			successful: this.cleanup === 'clean',
			timedOut: this.timedOut,
			snapshot: this.state,
		});
	}

	private makeSnapshot(): ApplicationSnapshot {
		const view = this.journal.view();

		return Object.freeze({
			phase: this.phase,
			boot: this.boot,
			cleanup: this.cleanup,
			pendingAcquisitions: view.pendingAcquisitions,
			retainedResources: view.retainedResources,
			errors: Object.freeze([...this.diagnostics]),
		});
	}

	private publish(): void {
		// A resource transition wakes waiters immediately. Build a view only when observed.
		this.snapshot = undefined;
		const changed = this.changed;

		this.changed = undefined;
		changed?.resolve();
	}
}

function createApplication(definition: RuntimeDefinition): Application {
	return new OwnedApplication(normalize(definition));
}

export { aliasService, resourceService, service, valueService } from '../contracts/services';
export type * from '../contracts/application';
export type * from '../contracts/services';
export { ApplicationStateError, CORE_EXECUTION_CONTEXT_TOKEN, createApplication };
/** Validated, detached copy of an execution envelope; read a caller's envelope once through it. */
export { normalizeExecutionEnvelope };
export { prepareExecutionMetadata } from './executionContext';
