import { postgresDialect, type SqlDialect } from './sqlDialects';

/**
 * The PostgreSQL dialect, the only one. Needs no context; pass it to the exported query
 * builders such as `buildSelectQuery` and `buildGroupedSumQuery`.
 */
function currentSqlDialect(): SqlDialect {
	return postgresDialect;
}

export type { SqlDialect };
export { currentSqlDialect };
