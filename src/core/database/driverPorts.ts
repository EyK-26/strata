import type { OpenOutcome } from '../contracts/application';
import type { ServiceToken } from '../contracts/token';

import type { DatabasePoolMetrics, DatabasePoolSnapshot } from './acquisitionMetrics';
import type { DatabaseSession, TransactionSession } from './session';

type SqlStatement = Readonly<{ text: string; params: readonly unknown[] }>;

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
	/** The pool of `DATABASE_SESSION_TOKEN` and of the models. */
	main: DatabaseConnectionOptions;
	/** A second pool under its own login, reached only through `token`. */
	operations?: Readonly<{
		connection: DatabaseConnectionOptions;
		token: ServiceToken<DatabaseSession>;
	}>;
	models?: readonly import('./modelAuthoring').AnyModelClass[];
	modelEffects?: readonly import('./definitions').ModelEffectsDeclaration[];
	preparation?: readonly import('../contracts/token').AnyServiceToken[];
	/** The account model, and how its rows are found and written. */
	accounts?: AccountModelPorts;
	/** The keyring of the encrypted columns; read when a model declares one. */
	fieldKeys?: () => import('../crypto/fieldEncryption').FieldEncryptionKeyring | undefined;
}>;

interface AccountModelPorts {
	readonly model: import('./modelAuthoring').AnyModelClass;
	/** `email` is an encrypted column whose lookup is `email_lookup`. */
	readonly encryptEmail: boolean;
	/** The predicate that finds an account by this address. */
	readonly emailWhere: (email: string) => Readonly<{ email?: string; email_lookup?: string }>;
	/**
	 * With workspaces, which read the accounts of their members and write none: runs `work` in a
	 * scope that names this account beside the workspace.
	 */
	readonly inAccount?: <T>(
		database: TransactionSession,
		id: number,
		work: () => Promise<T>,
	) => Promise<T>;
}

type TransactionCharacteristics = Readonly<{
	isolation?: 'read uncommitted' | 'read committed' | 'repeatable read' | 'serializable';
	readOnly?: boolean;
}>;

type TransactionOptions = TransactionCharacteristics &
	Readonly<{
		acquisitionSignal?: AbortSignal;
	}>;

type CheckoutOptions = Readonly<{
	signal?: AbortSignal;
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
	execute<Row>(
		statement: SqlStatement,
		/** `signal` abandons the checkout; `cancel` also cancels the statement once it runs. */
		options?: Readonly<{ signal?: AbortSignal; cancel?: AbortSignal }>,
	): Promise<readonly Row[]>;
	checkout(options?: CheckoutOptions): Promise<OpenOutcome<RawPin>>;
	close(): void | Promise<void>;
}

export type {
	AccountModelPorts,
	DatabasePoolMetrics,
	DatabasePoolSnapshot,
	CheckoutOptions,
	ControlEvidence,
	ControlPhase,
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
