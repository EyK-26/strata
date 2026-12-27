import { QueryInputError } from './errors';

/** Every table and column name in SQL text passes here: only plain identifiers are accepted. */
function quoteIdentifier(identifier: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
		throw new Error(`Invalid SQL identifier: ${identifier}`);
	}

	return `"${identifier}"`;
}

/** Conflict handling appended to an INSERT. No update columns means "do nothing". */
function upsertSuffix(
	conflictColumns: readonly string[],
	updateColumns: readonly string[],
): string {
	const target = conflictColumns.map(quoteIdentifier).join(', ');

	if (updateColumns.length === 0) {
		return ` ON CONFLICT (${target}) DO NOTHING`;
	}

	const assignments = updateColumns.map((column) => {
		const quoted = quoteIdentifier(column);

		return `${quoted} = excluded.${quoted}`;
	});

	return ` ON CONFLICT (${target}) DO UPDATE SET ${assignments.join(', ')}`;
}

function returningSuffix(columns: string): string {
	return ` RETURNING ${columns}`;
}

function qualifyColumn(tableName: string, column: string): string {
	return `${quoteIdentifier(tableName)}.${quoteIdentifier(column)}`;
}

function resolveQualifiedColumn(defaultTable: string, columnName: string): string {
	if (columnName.includes('.')) {
		const parts = columnName.split('.');

		const [table, column] = parts;

		if (!table || !column || parts.length !== 2) {
			throw new TypeError(`Invalid qualified column: ${columnName}`);
		}

		return qualifyColumn(table, column);
	}

	return qualifyColumn(defaultTable, columnName);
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

/** Bun infers these primitive bindings as SQL numbers or booleans, even in JSON columns. */
class JsonScalarParameter {
	constructor(readonly value: number | boolean) {}
}

function pushParam(values: unknown[], value: unknown): string {
	if (values.length >= 65535) {
		throw new RangeError('PostgreSQL queries cannot exceed 65535 bound parameters.');
	}

	assertExactParameter(value);

	if (value instanceof JsonScalarParameter) {
		values.push(JSON.stringify(value.value));

		return `$${values.length}::text::json`;
	}

	values.push(value);

	return `$${values.length}`;
}

export {
	assertExactParameter,
	JsonScalarParameter,
	normalizeDirection,
	parseQualifiedColumn,
	pushParam,
	qualifyColumn,
	quoteIdentifier,
	resolveQualifiedColumn,
	returningSuffix,
	upsertSuffix,
};
