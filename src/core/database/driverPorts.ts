import type { OpenOutcome } from '../contracts/application';
import type { ServiceToken } from '../contracts/token';

import type {
	DatabasePoolMetrics,
	DatabasePoolSnapshot,
	TransactionAcquisitionMetrics,
} from './acquisitionMetrics';
import type { DatabaseSession } from './session';
import type { SqlDialect } from './sqlDialects';

type SqlStatement = Readonly<{ text: string; params: readonly unknown[] }>;

type DatabaseCapabilities = Readonly<{
	transactions: true;
	savepoints: boolean;
	rowLocks: boolean;
	postgresRls: boolean;
	cancellableCheckout: boolean;
	observableCheckout: boolean;
	isolatedDiscard: boolean;
}>;

/** PostgreSQL is the only engine, so a connection is its `postgres://` URL and pool settings. */
type DatabaseConnectionOptions = Readonly<{
	url: string;
	max?: number;
	idleTimeout?: number;
	maxLifetime?: number;
	connectionTimeout?: number;
	/** Maximum time waiting for a framework-owned connection, in seconds; not a query timeout. */
	poolTimeout?: number;
}>;

type DatabaseDefinition = Readonly<{
	default: string;
	connections: Readonly<Record<string, DatabaseConnectionOptions>>;
	/** Private execution capability; this pool is excluded from ordinary named selection. */
	isolated?: Readonly<{ connection: string; token: ServiceToken<DatabaseSession> }>;
	models?: readonly (
		import('./definitions').AnyModelDefinition | import('./modelAuthoring').AnyModelClass
	)[];
	modelEffects?: readonly import('./definitions').ModelEffectsDeclaration[];
	preparation?: readonly import('../contracts/token').AnyServiceToken[];
	/** How the account model stores and finds email addresses. */
	accountEmails?: AccountEmails;
}>;

interface AccountEmails {
	readonly model: import('./modelAuthoring').AnyModelClass;
	/** Read when a query needs it: the keys may only be wanted then. */
	readonly rule: () => Readonly<{
		/** `email` holds ciphertext, so no query may filter on it. */
		sealed: boolean;
		/** The predicate that finds an account by this address. */
		where: (email: string) => Readonly<{ email?: string; email_lookup?: string }>;
	}>;
}

type TransactionCharacteristics = Readonly<{
	isolation?: 'read uncommitted' | 'read committed' | 'repeatable read' | 'serializable';
	readOnly?: boolean;
}>;

type TransactionOptions = TransactionCharacteristics &
	Readonly<{
		acquisitionSignal?: AbortSignal;
		acquisitionMetrics?: TransactionAcquisitionMetrics;
	}>;

type CheckoutOptions = Readonly<{
	signal?: AbortSignal;
	metrics?: TransactionAcquisitionMetrics;
}>;

type FailureTag = Readonly<{ error: unknown }>;

type Decision<R> = Readonly<{ finish: 'commit' | 'rollback'; result: R }>;

type DecisionStage<R> =
	| Readonly<{ kind: 'callback-not-entered' }>
	| Readonly<{ kind: 'callback-running' }>
	| Readonly<{ kind: 'callback-failed'; error: unknown }>
	| Readonly<{ kind: 'decided'; decision: Decision<R> }>;

type ControlPhase =
	'begin' | 'savepoint' | 'release-savepoint' | 'rollback-to' | 'commit' | 'rollback';

type ControlEvidence = Readonly<{
	phase: ControlPhase;
	acknowledgement: 'confirmed-reply' | 'proven-not-applied' | 'unknown';
	failure: FailureTag | null;
}>;

type DataDisposition = 'not-started' | 'committed' | 'rolled-back' | 'unknown';

type NativeState = 'idle' | 'transaction-active' | 'unknown';

type Terminal<R> = Readonly<{
	data: DataDisposition;
	nativeState: NativeState;
	stage: DecisionStage<R>;
	phases: readonly ControlEvidence[];
	failure: FailureTag | null;
}>;

type SavepointTerminal<R> = Readonly<{
	data: 'not-started' | 'released' | 'rolled-back' | 'unknown';
	nativeState: NativeState;
	stage: DecisionStage<R>;
	phases: readonly ControlEvidence[];
	failure: FailureTag | null;
}>;

type DisposeAck =
	| Readonly<{ ok: true }>
	| Readonly<{ ok: false; error: unknown; ownership: 'retained' | 'unknown' }>;

interface RawTransaction {
	/** Rows of the opening statement, when the driver sent it together with BEGIN. */
	readonly opened?: Promise<readonly unknown[]>;
	/** `cancel` aborting while the statement runs cancels it on the server. */
	execute<Row>(statement: SqlStatement, cancel?: AbortSignal): Promise<readonly Row[]>;
	savepoint<R>(
		work: (child: RawTransaction) => Promise<Decision<R>>,
	): Promise<SavepointTerminal<R>>;
}

interface RawPin {
	begin<R>(
		work: (tx: RawTransaction) => Promise<Decision<R>>,
		options?: TransactionCharacteristics,
		/**
		 * The first statement the callback will run. A driver may send it behind BEGIN without
		 * waiting and then expose it as `opened`; otherwise the callback executes it.
		 */
		opening?: SqlStatement,
		/** Cancels `opening` as `RawTransaction.execute` does. BEGIN and COMMIT always finish. */
		cancel?: AbortSignal,
	): Promise<Terminal<R>>;
	release(): Promise<DisposeAck>;
	discard(): Promise<DisposeAck>;
}

interface RawPool {
	/** Native framework observations; custom pools may omit this capability. */
	readonly metrics?: { snapshot(): DatabasePoolSnapshot };
	readonly dialect: SqlDialect;
	readonly capabilities: DatabaseCapabilities;
	execute<Row>(
		statement: SqlStatement,
		/** `signal` abandons the checkout; `cancel` also cancels the statement once it runs. */
		options?: Readonly<{ signal?: AbortSignal; cancel?: AbortSignal }>,
	): Promise<readonly Row[]>;
	checkout(options?: CheckoutOptions): Promise<OpenOutcome<RawPin>>;
	close(): void | Promise<void>;
}

export type {
	AccountEmails,
	DatabasePoolMetrics,
	DatabasePoolSnapshot,
	CheckoutOptions,
	ControlEvidence,
	ControlPhase,
	DatabaseCapabilities,
	DatabaseConnectionOptions,
	DatabaseDefinition,
	DataDisposition,
	Decision,
	DecisionStage,
	DisposeAck,
	FailureTag,
	NativeState,
	RawPin,
	RawPool,
	RawTransaction,
	SavepointTerminal,
	SqlStatement,
	Terminal,
	TransactionCharacteristics,
	TransactionOptions,
};
