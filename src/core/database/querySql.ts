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
		const [table, column] = columnName.split('.', 2);

		if (!table || !column) {
			throw new Error(`Invalid qualified column: ${columnName}`);
		}

		return qualifyColumn(dialect, table, column);
	}

	return qualifyColumn(dialect, defaultTable, columnName);
}

function parseQualifiedColumn(reference: string): { table: string; column: string } {
	const [table, column] = reference.split('.', 2);

	if (!table || !column) {
		throw new Error(`Join columns must be qualified as table.column: ${reference}`);
	}

	return { table, column };
}

function normalizeDirection(direction: 'ASC' | 'DESC' | 'asc' | 'desc' = 'ASC'): 'ASC' | 'DESC' {
	return direction.toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
}

/** Bun infers these primitive bindings as SQL numbers or booleans, even in JSON columns. */
const jsonScalar = Symbol.for('@getstrata/core/database/json-scalar');

function jsonScalarParameter(value: number | boolean) {
	return { [jsonScalar]: value };
}

function pushParam(dialect: SqlDialect, values: unknown[], value: unknown): string {
	if (values.length >= 65535) {
		throw new RangeError('PostgreSQL queries cannot exceed 65535 bound parameters.');
	}

	if (typeof value === 'object' && value !== null && jsonScalar in value) {
		values.push(JSON.stringify(value[jsonScalar]));

		return `${dialect.placeholder(values.length)}::text::json`;
	}

	values.push(value);

	return dialect.placeholder(values.length);
}

export {
	jsonScalarParameter,
	normalizeDirection,
	parseQualifiedColumn,
	pushParam,
	qualifyColumn,
	quoteIdentifier,
	resolveQualifiedColumn,
	returningSuffix,
};
