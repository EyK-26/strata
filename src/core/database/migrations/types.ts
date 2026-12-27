interface MigrationDatabase {
	/** Opens a transaction. A transactional migration runs in one already and cannot call it. */
	begin?(work: (transaction: MigrationDatabase) => Promise<void>): Promise<unknown>;
	/** Required for nontransactional migrations: all work and the session lock share one connection. */
	reserve?(options: {
		signal?: AbortSignal;
	}): Promise<MigrationDatabase & { release(): void | Promise<void> }>;
	readonly dialect?: import('../sqlDialects.ts').SqlDialect;
	unsafe<T = unknown>(query: string, params?: readonly unknown[]): Promise<T[]>;
}

/** Explicit destructive reset is distinct from an ordinary rollback. */
interface MigrationDownContext {
	operation: 'fresh';
}

interface Migration {
	name: string;
	/** Set false for PostgreSQL operations such as CREATE/DROP INDEX CONCURRENTLY. */
	readonly transactional?: boolean;
	up(db: MigrationDatabase): Promise<void>;
	down(db: MigrationDatabase, context?: MigrationDownContext): Promise<void>;
}

type MigrationStatus = {
	name: string;
	status: 'up' | 'pending' | 'missing';
	batch: number | null;
};

export type { Migration, MigrationDatabase, MigrationDownContext, MigrationStatus };
