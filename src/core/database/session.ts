import type { DatabaseCapabilities, SqlStatement, TransactionOptions } from './driverPorts';
import type { BoundRegistry } from './modelRegistry';
import type { SqlDialect } from './sqlDialects';
import type { AfterCommitBatch, TransactionSession } from './transactionSession';

interface DatabaseSession extends BoundRegistry {
	readonly dialect: SqlDialect;
	readonly capabilities: DatabaseCapabilities;
	execute<Row>(statement: SqlStatement): Promise<readonly Row[]>;
	transaction<T>(
		work: (tx: TransactionSession) => T | Promise<T>,
		options?: TransactionOptions,
	): Promise<T>;
	connection(name: string): DatabaseSession;
}

export type {
	DatabaseCapabilities,
	DatabasePoolMetrics,
	DatabasePoolSnapshot,
	DatabaseConnectionOptions,
	DatabaseDefinition,
	SqlStatement,
	TransactionOptions,
} from './driverPorts';
export type { AfterCommitBatch, DatabaseSession, TransactionSession };
