import { QueryInputError } from '@getstrata/core/database/errors';

import { JsonScalarParameter } from '#strata-orm-internal';

import type { SqlDialect } from './sqlDialects.ts';

function quoteIdentifier(dialect: SqlDialect, identifier: string): string {
	return dialect.quoteIdentifier(identifier);
}

function returningSuffix(dialect: SqlDialect, columns: string): string {
	return dialect.returningClause(columns);
}

function qualifyColumn(dialect: SqlDialect, tableName: string, column: string): string {
	return `${quoteIdentifier(dialect, tableName)}.${quoteIdentifier(dialect, column)}`;
}

function resolveQualifiedColumn(
	dialect: SqlDialect,
	defaultTable: string,
	columnName: string,
): string {
	if (columnName.includes('.')) {
		const parts = columnName.split('.');

		const [table, column] = parts;

		if (!table || !column || parts.length !== 2) {
			throw new TypeError(`Invalid qualified column: ${columnName}`);
		}

		return qualifyColumn(dialect, table, column);
	}

	return qualifyColumn(dialect, defaultTable, columnName);
}

function parseQualifiedColumn(reference: string): { table: string; column: string } {
	const parts = reference.split('.');

	const [table, column] = parts;

	if (!table || !column || parts.length !== 2) {
		throw new TypeError(`Join columns must be qualified as table.column: ${reference}`);
	}

	return { table, column };
}

function normalizeDirection(direction: unknown = 'ASC'): 'ASC' | 'DESC' {
	const normalized = typeof direction === 'string' ? direction.toUpperCase() : direction;

	if (normalized !== 'ASC' && normalized !== 'DESC') {
		throw new TypeError('Invalid ordering direction: expected asc or desc.');
	}

	return normalized;
}

/**
 * Bun binds a safe integer as int8 and any other number as float8. An integer beyond
 * Number.MAX_SAFE_INTEGER then compares as a double (matching neighbouring BIGINT values)
 * and loses digits when stored as NUMERIC, and NaN or Infinity is never an exact value.
 * PostgreSQL text cannot hold U+0000, so a NUL string would only fail later as a 500.
 */
function assertExactParameter(value: unknown, context = 'Query parameter'): void {
	if (
		typeof value === 'number' &&
		(!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
	) {
		throw new QueryInputError(
			`${context} is not an exact number (${String(value)}): numbers must be finite and integers must be safe (at most ${Number.MAX_SAFE_INTEGER} in magnitude). Pass a bigint or a string instead.`,
		);
	}

	if (typeof value === 'string') {
		if (value.includes('\0')) {
			throw new QueryInputError(`${context} cannot contain a NUL character (U+0000).`);
		}

		if (!value.isWellFormed()) {
			throw new QueryInputError(`${context} must be well-formed Unicode.`);
		}
	}

	if (value instanceof Date && !Number.isFinite(value.getTime())) {
		throw new QueryInputError(`${context} must be a valid Date.`);
	}
}

function pushParam(dialect: SqlDialect, values: unknown[], value: unknown): string {
	if (values.length >= 65535) {
		throw new RangeError('PostgreSQL queries cannot exceed 65535 bound parameters.');
	}

	assertExactParameter(value);

	if (value instanceof JsonScalarParameter) {
		values.push(JSON.stringify(value.value));

		return `${dialect.placeholder(values.length)}::text::json`;
	}

	values.push(value);

	return dialect.placeholder(values.length);
}

export {
	assertExactParameter,
	normalizeDirection,
	parseQualifiedColumn,
	pushParam,
	qualifyColumn,
	quoteIdentifier,
	resolveQualifiedColumn,
	returningSuffix,
};
