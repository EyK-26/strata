import { copyApplicationConfig } from '../config/configSnapshot';
import type {
	ApplicationConfig,
	ApplicationConfigValue,
	ExecutionActor,
	ExecutionContext,
	ExecutionEnvelope,
	TenantRef,
} from '../contracts/application';

type EnvelopeHead = ExecutionEnvelope extends infer Envelope
	? Envelope extends ExecutionEnvelope
		? Pick<Envelope, 'kind' | 'actor'>
		: never
	: never;

type EnvelopeFields = {
	-readonly [Key in Exclude<keyof ExecutionEnvelope, 'kind' | 'actor'>]?: ExecutionEnvelope[Key];
};

// Capture platform operations once: envelope signals may override their public members.
function signalAccessor(name: 'aborted' | 'reason'): (this: unknown) => unknown {
	const getter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, name)?.get;

	if (!getter) {
		throw new TypeError('Platform AbortSignal accessors are required.');
	}

	return getter;
}

const signalAborted = signalAccessor('aborted');

const signalReason = signalAccessor('reason');

const addListener = EventTarget.prototype.addEventListener;

const removeListener = EventTarget.prototype.removeEventListener;

function aborted(signal: AbortSignal): boolean {
	// The platform getter returns a boolean; comparing keeps the result typed without a cast.
	return signalAborted.call(signal) === true;
}

function reason(signal: AbortSignal): unknown {
	return signalReason.call(signal);
}

/** Both accessors are intrinsic brand checks; proxies and lookalikes throw here. */
function assertAbortSignal(value: unknown): asserts value is AbortSignal {
	signalAborted.call(value);
	signalReason.call(value);
}

function record(input: unknown, keys: readonly string[]): Record<string, unknown> {
	if (input === null || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('Execution data must be a plain record.');
	}

	const prototype = Object.getPrototypeOf(input);

	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError('Execution data must be a plain record.');
	}

	const result: Record<string, unknown> = Object.create(null);

	for (const key of Reflect.ownKeys(input)) {
		if (typeof key !== 'string' || !keys.includes(key)) {
			throw new TypeError('Unknown execution data field.');
		}

		const descriptor = Object.getOwnPropertyDescriptor(input, key);

		if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
			throw new TypeError('Execution data must contain enumerable own data fields.');
		}

		result[key] = descriptor.value;
	}

	return result;
}

function readDrainOnStop(options: unknown): boolean {
	if (options === undefined) {
		return false;
	}

	const { drainOnStop } = record(options, ['drainOnStop']);

	if (drainOnStop !== undefined && typeof drainOnStop !== 'boolean') {
		throw new TypeError('Execution drainOnStop must be boolean.');
	}

	return drainOnStop === true;
}

/** The only non-array object member of the plain-data union is the config record itself. */
function isConfigRecord(value: ApplicationConfigValue): value is ApplicationConfig {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidMetadata(): never {
	throw new TypeError('Execution metadata must be a plain record.');
}

function metadata(value: unknown): ApplicationConfig {
	// Kept unnarrowed so the copy yields the plain-data union rather than a deep-readonly object.
	const input: unknown = value;

	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return invalidMetadata();
	}

	// A successful copy is structurally identical to the record checked above.
	const copied = copyApplicationConfig(input);

	return isConfigRecord(copied) ? copied : invalidMetadata();
}

function tenantRef(input: unknown): TenantRef {
	const { id } = record(input, ['id']);

	if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
		throw new TypeError('Execution tenant requires a positive integer id.');
	}

	return Object.freeze({ id });
}

function nonempty(value: unknown): asserts value is string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new TypeError('Execution identifiers and policies must be nonempty strings.');
	}
}

function actor(input: unknown): ExecutionActor {
	const value = record(input, ['kind', 'claims', 'policy']);

	if (value.kind === 'principal' && !('policy' in value)) {
		return Object.freeze({ kind: 'principal', claims: metadata(value.claims) });
	}

	if (value.kind === 'system' && !('claims' in value)) {
		nonempty(value.policy);

		return Object.freeze({ kind: 'system', policy: value.policy });
	}

	throw new TypeError('Invalid execution actor.');
}

// Only detached, deeply frozen snapshots created here are reusable. A caller
// freezing its own input does not establish that the nested graph is immutable.
const preparedMetadata = new WeakSet<object>();

function prepareExecutionMetadata(input: ApplicationConfig): ApplicationConfig {
	const snapshot = metadata(input);

	preparedMetadata.add(snapshot);

	return snapshot;
}

function isPreparedMetadata(input: unknown): input is ApplicationConfig {
	return typeof input === 'object' && input !== null && preparedMetadata.has(input);
}

/** Ordinary metadata is copied on every admission. */
type NormalizedEnvelope<Envelope extends ExecutionEnvelope = ExecutionEnvelope> = Envelope & {
	readonly metadata: ApplicationConfig;
};

/** Validation and copying perform no timer, listener, container or factory effects. */
/** A job envelope always carries its actor: normalization throws without one. */
function normalizeExecutionEnvelope(
	input: Readonly<{ kind: 'job' }>,
): NormalizedEnvelope<Extract<ExecutionEnvelope, { kind: 'job' }>>;
function normalizeExecutionEnvelope(input: unknown): NormalizedEnvelope;
function normalizeExecutionEnvelope(input: unknown): NormalizedEnvelope {
	const value = record(input, [
		'kind',
		'actor',
		'externalId',
		'metadata',
		'tenant',
		'signal',
		'deadlineAtMs',
	]);

	if (value.kind !== 'command' && value.kind !== 'request' && value.kind !== 'job') {
		throw new TypeError('Invalid execution kind.');
	}

	let head: EnvelopeHead;

	if (value.actor !== undefined) {
		head = { kind: value.kind, actor: actor(value.actor) };
	} else if (value.kind === 'job') {
		throw new TypeError('Job executions require an actor.');
	} else {
		head = { kind: value.kind };
	}

	const result: EnvelopeFields = {};

	if (value.externalId !== undefined) {
		nonempty(value.externalId);
		result.externalId = value.externalId;
	}

	const copiedMetadata = isPreparedMetadata(value.metadata)
		? value.metadata
		: metadata(value.metadata === undefined ? {} : value.metadata);

	// Reserve metadata's position in the field order; the final spread repeats the value.
	result.metadata = copiedMetadata;

	if (value.tenant !== undefined) {
		result.tenant = tenantRef(value.tenant);
	}

	if (value.signal !== undefined) {
		assertAbortSignal(value.signal);
		result.signal = value.signal;
	}

	if (value.deadlineAtMs !== undefined) {
		if (typeof value.deadlineAtMs !== 'number') {
			throw new TypeError('Invalid execution deadline.');
		}

		if (!Number.isSafeInteger(value.deadlineAtMs) || value.deadlineAtMs < 0) {
			throw new RangeError('Execution deadline must be a nonnegative safe integer.');
		}

		result.deadlineAtMs = value.deadlineAtMs;
	}

	return Object.freeze({ ...head, ...result, metadata: copiedMetadata });
}

class ExecutionDeadlineError extends Error {
	readonly code = 'EXECUTION_DEADLINE';
	constructor(
		readonly applicationId: string,
		readonly executionId: string,
	) {
		super('EXECUTION_DEADLINE');
	}
}

function ownExecutionContext(
	envelope: NormalizedEnvelope,
	applicationId: string,
	appSignal: AbortSignal,
	executionId: string = crypto.randomUUID(),
	onDeadline?: () => void,
) {
	const controller = new AbortController();

	// One external signal and one owner at a time. Admission transfers the
	// owner from application cancellation to the drain signal.
	const external = envelope.signal;

	let owner = appSignal;

	let timer: ReturnType<typeof setTimeout> | undefined;

	let disposed = false;

	const cancel = (signal: AbortSignal): void => {
		if (!disposed && aborted(signal) && !controller.signal.aborted) {
			controller.abort(reason(signal));
		}
	};

	const onExternal = () => {
		if (external) {
			cancel(external);
		}
	};

	const onOwner = () => cancel(owner);

	const dispose = (): void => {
		disposed = true;

		if (timer !== undefined) {
			clearTimeout(timer);
		}

		if (external) {
			removeListener.call(external, 'abort', onExternal);
		}

		removeListener.call(owner, 'abort', onOwner);
	};

	try {
		// At admission an already cancelled external signal precedes the deadline.
		if (external) {
			addListener.call(external, 'abort', onExternal);
			cancel(external);
		}

		addListener.call(owner, 'abort', onOwner);
		cancel(owner);

		const deadline = envelope.deadlineAtMs;

		// Timers can be delayed behind synchronous work and promise microtasks. Check
		// wall time at each admission/publication boundary without scheduling more timers.
		const refreshDeadline = (): number | undefined => {
			if (disposed || deadline === undefined || (controller.signal.aborted && !onDeadline)) {
				return;
			}

			const remaining = deadline - Date.now();

			if (remaining <= 0) {
				const report = onDeadline;

				onDeadline = undefined;

				if (!controller.signal.aborted) {
					controller.abort(new ExecutionDeadlineError(applicationId, executionId));
				}

				report?.();

				return;
			}

			return remaining;
		};

		const check = (): void => {
			refreshDeadline();

			if (controller.signal.aborted) {
				throw controller.signal.reason;
			}
		};

		if (deadline !== undefined) {
			const tick = (): void => {
				const remaining = refreshDeadline();

				if (remaining !== undefined) {
					timer = setTimeout(tick, Math.min(remaining, 2_147_483_647));
				}
			};

			tick();
		}

		const context: ExecutionContext = Object.freeze({
			...envelope,
			applicationId,
			executionId,
			signal: controller.signal,
			deadlineAtMs: deadline,
		});

		return {
			context,
			dispose,
			check,
			refreshDeadline,
			admit(drainSignal: AbortSignal): void {
				check();

				if (drainSignal !== owner) {
					addListener.call(drainSignal, 'abort', onOwner);
					removeListener.call(owner, 'abort', onOwner);
					owner = drainSignal;
				}

				cancel(owner);
				check();
			},
		};
	} catch (error) {
		dispose();
		throw error;
	}
}

export type { NormalizedEnvelope };
export {
	normalizeExecutionEnvelope,
	ownExecutionContext,
	prepareExecutionMetadata,
	readDrainOnStop,
};
