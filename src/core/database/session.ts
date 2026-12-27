import type { SqlStatement, TransactionOptions } from './driverPorts';
import type { BoundRegistry } from './modelRegistry';
import type { AfterCommitBatch, TransactionSession } from './transactionSession';

interface DatabaseSession extends BoundRegistry {
	execute<Row>(statement: SqlStatement): Promise<readonly Row[]>;
	transaction<T>(
		work: (tx: TransactionSession) => T | Promise<T>,
		options?: TransactionOptions,
	): Promise<T>;
	connection(name: string): DatabaseSession;
}

/**
 * What a helper function takes to run queries: the session of a request, command or job, or a
 * transaction of one.
 */
type Database = BoundRegistry & Pick<TransactionSession, 'execute' | 'transaction'>;

export type {
	DatabasePoolMetrics,
	DatabasePoolSnapshot,
	DatabaseConnectionOptions,
	DatabaseDefinition,
	SqlStatement,
	TransactionOptions,
} from './driverPorts';
export type { AfterCommitBatch, Database, DatabaseSession, TransactionSession };
