interface MigrationDatabase {
	/** Opens a transaction. A transactional migration runs in one already and cannot call it. */
	begin?(work: (transaction: MigrationDatabase) => Promise<void>): Promise<unknown>;
	/** Required for nontransactional migrations: all work and the session lock share one connection. */
	reserve?(options: {
		signal?: AbortSignal;
	}): Promise<MigrationDatabase & { release(): void | Promise<void> }>;
	unsafe<T = unknown>(query: string, params?: readonly unknown[]): Promise<T[]>;
}

interface Migration {
	name: string;
	/** Set false for PostgreSQL operations such as CREATE/DROP INDEX CONCURRENTLY. */
	readonly transactional?: boolean;
	up(db: MigrationDatabase): Promise<void>;
	down(db: MigrationDatabase): Promise<void>;
}

type MigrationStatus = {
	name: string;
	status: 'up' | 'pending' | 'missing';
	batch: number | null;
};

export type { Migration, MigrationDatabase, MigrationStatus };
