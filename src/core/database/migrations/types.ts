interface MigrationDatabase {
	/** A connection-owned PostgreSQL transaction, or a savepoint in an existing owner. */
	begin?(work: (transaction: MigrationDatabase) => Promise<void>): Promise<unknown>;
	/** Required for nontransactional migrations: all work and the session lock share one connection. */
	reserve?(options: {
		signal?: AbortSignal;
	}): Promise<MigrationDatabase & { release(): void | Promise<void> }>;
	readonly dialect?: import('../sqlDialects.ts').SqlDialect;
	unsafe<T = unknown>(query: string, params?: readonly unknown[]): Promise<T[]>;
	schema?: import('../schema/schema.ts').SchemaBuilder;
}

/** Explicit destructive reset is distinct from an ordinary rollback. */
interface MigrationDownContext {
	operation: 'fresh';
}

interface Migration {
	name: string;
	/** Set by directory discovery for applied migration integrity checks. */
	readonly checksum?: string;
	/** Set false for PostgreSQL operations such as CREATE/DROP INDEX CONCURRENTLY. */
	readonly transactional?: boolean;
	up(db: MigrationDatabase): Promise<void>;
	down(db: MigrationDatabase, context?: MigrationDownContext): Promise<void>;
}

type MigrationStatus = {
	name: string;
	status: 'up' | 'pending' | 'missing' | 'changed';
	batch: number | null;
};

export type { Migration, MigrationDatabase, MigrationDownContext, MigrationStatus };
