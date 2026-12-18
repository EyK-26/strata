/** PostgreSQL is the only database; connection options name it with this literal. */
type PostgresDriver = 'pgsql';

interface SqlDialect {
	placeholder(index: number): string;
	quoteIdentifier(identifier: string): string;
	nowExpression(): string;
	/** Authoritative database wall clock for persisted lease/retry deadlines. */
	epochMillisecondsExpression(): string;
	/** Current reads/row locks. */
	rowLockClause(skipLocked?: boolean): string;
	/** Render a Date as a literal this engine accepts for a timestamp column. */
	timestampValue(value: Date): string;
	returningClause(columns: string): string;
	ilikeOperator(): 'ILIKE' | 'LIKE';
	nullsLastSuffix(): string;
	castToText(expression: string): string;
	/** Conflict handling appended to an INSERT. Empty updates mean "do nothing". */
	upsertSuffix(conflictColumns: readonly string[], updateColumns: readonly string[]): string;
}

function assertSafeIdentifier(identifier: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
		throw new Error(`Invalid SQL identifier: ${identifier}`);
	}

	return identifier;
}

function quoteIdentifierFor(
	dialect: { quoteIdentifier(value: string): string },
	column: string,
): string {
	return dialect.quoteIdentifier(column);
}

const postgresDialect: SqlDialect = Object.freeze({
	placeholder(index: number): string {
		return `$${index}`;
	},
	quoteIdentifier(identifier: string): string {
		return `"${assertSafeIdentifier(identifier)}"`;
	},
	nowExpression(): string {
		return 'NOW()';
	},
	epochMillisecondsExpression(): string {
		return 'CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)';
	},
	rowLockClause(skipLocked = false): string {
		return ` FOR UPDATE${skipLocked ? ' SKIP LOCKED' : ''}`;
	},
	timestampValue(value: Date): string {
		return value.toISOString();
	},
	returningClause(columns: string): string {
		return ` RETURNING ${columns}`;
	},
	ilikeOperator(): 'ILIKE' {
		return 'ILIKE';
	},
	nullsLastSuffix(): string {
		return ' NULLS LAST';
	},
	castToText(expression: string): string {
		return `${expression}::text`;
	},
	upsertSuffix(conflictColumns: readonly string[], updateColumns: readonly string[]): string {
		const target = conflictColumns.map((column) => quoteIdentifierFor(this, column)).join(', ');

		if (updateColumns.length === 0) {
			return ` ON CONFLICT (${target}) DO NOTHING`;
		}

		const assignments = updateColumns
			.map((column) => {
				const quoted = quoteIdentifierFor(this, column);

				return `${quoted} = excluded.${quoted}`;
			})
			.join(', ');

		return ` ON CONFLICT (${target}) DO UPDATE SET ${assignments}`;
	},
});

/** Rejects a connection that names any driver but PostgreSQL. */
function assertPostgresDriver(driver: unknown): asserts driver is PostgresDriver {
	if (driver !== 'pgsql') {
		const named = typeof driver === 'string' ? `"${driver}"` : typeof driver;

		throw new TypeError(
			`Unsupported database driver ${named}; Strata supports PostgreSQL ("pgsql") only.`,
		);
	}
}

export type { PostgresDriver, SqlDialect };
export { assertPostgresDriver, postgresDialect };
