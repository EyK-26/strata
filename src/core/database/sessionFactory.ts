import type { ExecutionContext } from '../contracts/application';
import type { ExecutionOperations } from '../contracts/executionOperations';
import type { OwnedExecution } from '../contracts/executionOwnership';
import { markFrameworkAuthority } from '../contracts/handlerScope';

import type { SqlStatement, TransactionOptions } from './driverPorts';
import { databaseFailure } from './errors';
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

	const { pool } = manager;

	let transactions: TransactionRuntime | undefined;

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
			root,
			Object.freeze({ app: prepared.app, configuredPool: manager.configuredPool(pool) }),
		));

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

	const root: DatabaseSession = {
		table: (definition) => registry.table(definition),
		get model() {
			return registry.model;
		},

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
	};

	const registry = factory.attach(
		{ transactional: false, session: root },
		{
			pool,
			branch: root,
			assertActive,
			run,
			registerRestore: () => {
				assertActive();
			},
			root: () => root,
		},
	);

	markFrameworkAuthority(Object.freeze(root));
	registerTransactionOpening(root, runtime, pool);

	return root;
}

export { createDatabaseSession };
