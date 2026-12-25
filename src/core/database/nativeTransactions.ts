import type {
	ControlEvidence,
	ControlPhase,
	Decision,
	DecisionStage,
	FailureTag,
	NativeState,
	RawTransaction,
	SavepointTerminal,
	SqlStatement,
	Terminal,
	TransactionCharacteristics,
} from './driverPorts';
import { assertBusinessTransactionSql, transactionBeginSql } from './transactionSql';

type NativeControl = {
	execute<Row>(statement: SqlStatement, cancel?: AbortSignal): Promise<readonly Row[]>;
	control(sql: string): Promise<{ command?: string | null }>;
	/** An authoritative native COMMIT rejection that ended the transaction. */
	commitRolledBack?(error: unknown): boolean;
	/** Physically close this pin; acknowledgement proves no uncommitted writes can survive. */
	abort?(): Promise<void>;
	/** Local native evidence only; never derive this from an error's payload. */
	state?(): NativeState;
	beginSql?: string;
	/** Send `opening` right behind `sql` without waiting for its reply, when the driver can. */
	beginWith?(
		sql: string,
		opening: SqlStatement,
		cancel?: AbortSignal,
	):
		| Readonly<{
				begun: Promise<{ command?: string | null }>;
				opened: Promise<readonly unknown[]>;
		  }>
		| undefined;
};

const failure = (error: unknown): FailureTag => Object.freeze({ error });

/**
 * The one boundary where native driver result rows take a caller's row type. Every
 * `execute<Row>` / `unsafe<Row>` call names the shape its own SQL selects; drivers return
 * plain row objects and cannot check that shape at runtime, so the rows pass through as-is.
 */
function driverRows<Row>(rows: unknown[]): Row[];
function driverRows<Row>(rows: readonly unknown[]): readonly Row[];
function driverRows<Row>(rows: readonly unknown[]): readonly Row[] {
	return rows as readonly Row[];
}

/**
 * A transaction or savepoint outcome. `Settled` is what a confirmed COMMIT or RELEASE yields:
 * `committed`/`rolled-back` for a transaction ({@link Terminal}), `released` for a savepoint
 * ({@link SavepointTerminal}).
 */
type Outcome<R, Settled extends string> = Readonly<{
	data: 'not-started' | 'rolled-back' | 'unknown' | Settled;
	nativeState: NativeState;
	stage: DecisionStage<R>;
	phases: readonly ControlEvidence[];
	failure: FailureTag | null;
}>;

type ControlReply = Awaited<ReturnType<NativeControl['control']>>;

const settleCommit = (reply: ControlReply): 'committed' | 'rolled-back' =>
	// PostgreSQL can reply ROLLBACK to COMMIT on a failed transaction.
	reply.command === 'ROLLBACK' ? 'rolled-back' : 'committed';

const settleRelease = (): 'released' => 'released';

function nativeTransaction(control: NativeControl) {
	let state: NativeState = 'idle';

	let sequence = 0;

	let running = false;

	const knownState = () => control.state?.() ?? 'unknown';

	async function run<R, Settled extends string>(
		work: (tx: RawTransaction) => Promise<Decision<R>>,
		settle: (reply: ControlReply) => Settled,
		savepoint?: string,
		beginSql?: string,
		opening?: SqlStatement,
		cancel?: AbortSignal,
	): Promise<Outcome<R, Settled>> {
		const phases: ControlEvidence[] = [];

		let stage: DecisionStage<R> = Object.freeze({ kind: 'callback-not-entered' });

		let terminalFailure: FailureTag | null = null;

		let data: Outcome<R, Settled>['data'] = 'not-started';

		let open = false;

		let childActive = false;

		let rolledBackAtCommit = false;

		const phase = async (name: ControlPhase, sql: string, sent?: Promise<ControlReply>) => {
			try {
				const reply = await (sent ?? control.control(sql));

				phases.push(
					Object.freeze({ phase: name, acknowledgement: 'confirmed-reply', failure: null }),
				);

				return reply;
			} catch (error) {
				const proof = knownState();

				const commitRollback = name === 'commit' && control.commitRolledBack?.(error) === true;

				const notApplied =
					(name === 'commit' && proof === 'transaction-active') ||
					(name === 'begin' && proof === 'idle');

				rolledBackAtCommit ||= commitRollback;
				phases.push(
					Object.freeze({
						phase: name,
						acknowledgement: commitRollback
							? 'confirmed-reply'
							: notApplied
								? 'proven-not-applied'
								: 'unknown',
						failure: failure(error),
					}),
				);
				state = proof;
				throw error;
			}
		};

		const result = (): Outcome<R, Settled> =>
			Object.freeze({
				data,
				nativeState: state,
				stage,
				phases: Object.freeze([...phases]),
				failure: terminalFailure,
			});

		const startSql = savepoint
			? `SAVEPOINT ${savepoint}`
			: (beginSql ?? control.beginSql ?? 'BEGIN');

		let opened: Promise<readonly unknown[]> | undefined;

		try {
			let sent: Promise<ControlReply> | undefined;

			if (opening) {
				assertBusinessTransactionSql(opening.text);
				const together = control.beginWith?.(startSql, opening, cancel);

				if (together) {
					sent = together.begun;
					opened = together.opened;
					// Observed here: a transaction that ends early never reads it.
					void opened.catch(() => {});
				}
			}

			await phase(savepoint ? 'savepoint' : 'begin', startSql, sent);
			state = 'transaction-active';
			open = true;
		} catch (error) {
			terminalFailure = failure(error);
			data = state === 'idle' && !savepoint ? 'not-started' : 'unknown';
			// The pin is released only after everything sent on it has settled.
			await opened?.catch(() => {});

			return result();
		}
		const transaction: RawTransaction = Object.freeze({
			...(opened ? { opened } : {}),
			execute<Row>(statement: SqlStatement, cancel?: AbortSignal): Promise<readonly Row[]> {
				if (!open || childActive) {
					return Promise.reject(new Error('Native transaction branch is not active.'));
				}

				return control.execute<Row>(statement, cancel);
			},
			async savepoint<T>(
				callback: (child: RawTransaction) => Promise<Decision<T>>,
			): Promise<SavepointTerminal<T>> {
				if (!open || childActive) {
					throw new Error('Native transaction branch is not active.');
				}

				childActive = true;
				try {
					return await run(callback, settleRelease, `strata_sp_${++sequence}`);
				} finally {
					childActive = false;
				}
			},
		});

		stage = Object.freeze({ kind: 'callback-running' });
		try {
			const decision = await work(transaction);

			if (!decision || (decision.finish !== 'commit' && decision.finish !== 'rollback')) {
				throw new TypeError('Invalid native transaction decision.');
			}

			stage = Object.freeze({
				kind: 'decided',
				decision: Object.freeze({ finish: decision.finish, result: decision.result }),
			});
		} catch (error) {
			stage = Object.freeze({ kind: 'callback-failed', error });
		} finally {
			open = false;
		}
		const rollback = async () => {
			if (savepoint) {
				await phase('rollback-to', `ROLLBACK TO SAVEPOINT ${savepoint}`);
				await phase('release-savepoint', `RELEASE SAVEPOINT ${savepoint}`);
				state = 'transaction-active';
			} else {
				await phase('rollback', 'ROLLBACK');
				state = 'idle';
			}
		};

		if (stage.kind === 'decided' && stage.decision.finish === 'commit') {
			try {
				const reply = await phase(
					savepoint ? 'release-savepoint' : 'commit',
					savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT',
				);

				data = settle(reply);
				state = savepoint ? 'transaction-active' : 'idle';
			} catch (error) {
				terminalFailure = failure(error);
				const commitNotApplied =
					!savepoint && state === 'transaction-active' && control.state !== undefined;

				data = rolledBackAtCommit ? 'rolled-back' : 'unknown';
				try {
					// Even when the data outcome is known, prove the pin is idle before reuse.
					await rollback();

					// A later rollback ACK proves idle, not that an uncertain COMMIT was undone.
					if (savepoint || commitNotApplied) {
						data = 'rolled-back';
					}
				} catch {
					/* Each control failure remains separately tagged in phases. */
				}
			}
		} else {
			try {
				await rollback();
				data = 'rolled-back';
			} catch (error) {
				terminalFailure = failure(error);
				data = 'unknown';

				// No COMMIT was sent. Physical close proves rollback even if SQL rollback
				// could not be acknowledged. This proof never applies after attempted COMMIT.
				if (!savepoint && control.abort) {
					try {
						await control.abort();
						data = 'rolled-back';
					} catch {
						// Disposal still owns an unconfirmed pin; keep the outcome unknown.
					}
				}
			}
		}

		return result();
	}

	return {
		get state() {
			return state;
		},
		async begin<R>(
			work: (tx: RawTransaction) => Promise<Decision<R>>,
			options?: TransactionCharacteristics,
			opening?: SqlStatement,
			cancel?: AbortSignal,
		): Promise<Terminal<R>> {
			if (running) {
				throw new Error('Native pin already has an active transaction.');
			}

			running = true;
			try {
				return await run(
					work,
					settleCommit,
					undefined,
					options?.isolation !== undefined || options?.readOnly !== undefined
						? transactionBeginSql(options)
						: undefined,
					opening,
					cancel,
				);
			} finally {
				running = false;
			}
		},
	};
}

export type { NativeControl };
export { driverRows, nativeTransaction };
