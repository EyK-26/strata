/** SQL builders for reads and writes; the implementation lives in the query* modules. */
import { buildJoinClause, buildOrderByClause } from './queryClauses.ts';
import {
	assertSafeProjectionExpression,
	buildCountQuery,
	buildGroupedCountQuery,
	buildGroupedSumQuery,
	buildLimitedHasManyQuery,
	buildLimitedRelationQuery,
	buildProjectionQuery,
	buildSelectQuery,
	EAGER_ROW_NUMBER,
} from './querySelect.ts';
import {
	parseQualifiedColumn,
	qualifyColumn,
	quoteIdentifier,
	resolveQualifiedColumn,
} from './querySql.ts';
import {
	buildAdvancedWhereClause,
	buildQueryWhereClause,
	buildWhereClause,
	resolveSoftDeleteColumn,
} from './queryWhere.ts';
import {
	buildConditionalWriteQuery,
	buildDeleteByIdQuery,
	buildIncrementQuery,
	buildInsertQuery,
	buildRestoreByIdQuery,
	buildSoftDeleteByIdQuery,
	buildUpdateQuery,
	buildUpsertQuery,
} from './queryWrite.ts';

export {
	assertSafeProjectionExpression,
	buildAdvancedWhereClause,
	buildConditionalWriteQuery,
	buildCountQuery,
	buildDeleteByIdQuery,
	buildGroupedCountQuery,
	buildGroupedSumQuery,
	buildIncrementQuery,
	buildInsertQuery,
	buildJoinClause,
	buildLimitedHasManyQuery,
	buildLimitedRelationQuery,
	buildOrderByClause,
	buildProjectionQuery,
	buildQueryWhereClause,
	buildRestoreByIdQuery,
	buildSelectQuery,
	buildSoftDeleteByIdQuery,
	buildUpdateQuery,
	buildUpsertQuery,
	buildWhereClause,
	EAGER_ROW_NUMBER,
	parseQualifiedColumn,
	qualifyColumn,
	quoteIdentifier,
	resolveQualifiedColumn,
	resolveSoftDeleteColumn,
};
