import { databaseFailure } from '@getstrata/core/database/errors';

import type { ExecutionContext } from '../contracts/application';
import type { ExecutionOperations } from '../contracts/executionOperations';
import type { OwnedExecution } from '../contracts/executionOwnership';
import { markFrameworkAuthority } from '../contracts/handlerScope';

import type { SqlStatement, TransactionOptions } from './driverPorts';
import type { DatabaseManager } from './manager';
import { createBoundRegistryFactory, type PreparedRegistry } from './modelRegistry';
import { recordDatabaseQuery } from './queryDiagnostics';
import type { DatabaseSession } from './session';
import { registerTransactionOpening } from './transactionOpening';
import {
	snapshotStatement,
	TransactionRuntime,
	type TransactionSession,
} from './transactionSession';

function rejected<T>(error: unknown): Promise<T> {
	const promise = Promise.reject<T>(error);

	void promise.catch(() => {});

	return promise;
}

/** Execution value facade; native pool disposal belongs exclusively to the application. */
function createDatabaseSession(
	manager: DatabaseManager,
	context: ExecutionContext,
	operations: ExecutionOperations,
	ownership: OwnedExecution,
	prepared: PreparedRegistry,
	modelSelection = true,
): DatabaseSession {
	const factory = createBoundRegistryFactory(
		prepared,
		context,
		ownership,
		(pool) => manager.configuredPool(pool),
		modelSelection,
	);

	type Pool = ReturnType<DatabaseManager['connection']>;

	const primary = manager.connection();

	let additional: Map<Pool, DatabaseSession> | undefined;

	let transactions: TransactionRuntime | undefined;

	// All connections share one branch guard, even when the first transaction
	// starts on a secondary pool. The execution lease always applies.
	const assertActive = () => {
		if (transactions) {
			transactions.assertOutside();
		} else {
			operations.assertActive();
		}
	};

	const runtime = () =>
		(transactions ??= new TransactionRuntime(
			context,
			operations,
			ownership,
			factory.attach,
			selectPool,
			(pool) => Object.freeze({ app: prepared.app, configuredPool: manager.configuredPool(pool) }),
		));

	function selectPool(pool: Pool): DatabaseSession {
		if (pool === primary) {
			return root;
		}

		additional ??= new Map();
		const cached = additional.get(pool);

		if (cached) {
			return cached;
		}

		const selected = createSession(pool);

		additional.set(pool, selected);

		return selected;
	}

	function createSession(pool: Pool): DatabaseSession {
		let registry: ReturnType<typeof factory.attach>;

		const run = <T>(work: () => T | Promise<T>): Promise<T> => {
			try {
				assertActive();

				return operations.operation(() => {
					assertActive();

					return work();
				});
			} catch (error) {
				return rejected(error);
			}
		};

		const session: DatabaseSession = {
			table: (definition) => registry.table(definition),
			get model() {
				return registry.model;
			},

			dialect: pool.dialect,
			capabilities: pool.capabilities,
			execute: <Row>(input: SqlStatement): Promise<readonly Row[]> => {
				try {
					assertActive();
					const statement = snapshotStatement(input);

					return operations.operation(() => {
						assertActive();
						const finish = recordDatabaseQuery(statement.text);

						try {
							const result = Promise.resolve(
								pool.execute<Row>(statement, {
									signal: context.signal,
									cancel: ownership.statementCancellation(context.signal),
								}),
							).catch((error: unknown) => {
								throw databaseFailure(error, context.signal);
							});

							return finish ? result.finally(finish) : result;
						} catch (error) {
							finish?.();
							throw databaseFailure(error, context.signal);
						}
					});
				} catch (error) {
					return rejected(error);
				}
			},
			transaction: <T>(
				work: (tx: TransactionSession) => T | Promise<T>,
				options?: TransactionOptions,
			) => runtime().run(pool, work, options),
			connection: (connection: string) => {
				assertActive();

				return selectPool(manager.connection(connection));
			},
		};

		registry = factory.attach(
			{ transactional: false, session },
			{
				pool,
				branch: session,
				assertActive,
				run,
				registerRestore: () => {
					assertActive();
				},
				root: () => session,
			},
		);

		const selected = markFrameworkAuthority(Object.freeze(session));

		registerTransactionOpening(selected, runtime, pool);

		return selected;
	}

	// Factories initialize before body admission; selection itself is resource-free.
	const root = createSession(primary);

	return root;
}

export { createDatabaseSession };
