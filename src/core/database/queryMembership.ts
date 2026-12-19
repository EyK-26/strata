import { assertExactParameter, pushParam } from './querySql.ts';
import type { SqlDialect } from './sqlDialects.ts';

const IN_ARRAY_THRESHOLD = 1000;

const POSTGRES_MAX_PARAMETERS = 65535;

/** Array input text stays one bound value; PostgreSQL infers its type from the left column. */
function postgresArrayText(values: readonly unknown[]): string {
	const elements = Array.from(values, (value) => {
		if (value === null) {
			return 'NULL';
		}

		if (value instanceof Date) {
			if (!Number.isFinite(value.getTime())) {
				throw new TypeError('IN filters require valid dates.');
			}

			value = value.toISOString();
		}

		if (typeof value === 'string' || typeof value === 'number') {
			assertExactParameter(value, 'IN filter value');
		}

		if (typeof value === 'string') {
			return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
		}

		if (typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'number') {
			return String(value);
		}

		throw new TypeError(
			'Large IN filters require strings, numbers, bigints, booleans, dates or null.',
		);
	});

	return `{${elements.join(',')}}`;
}

function buildInClause(
	dialect: SqlDialect,
	column: string,
	values: readonly unknown[],
	params: unknown[],
	negated = false,
): string {
	if (values.length === 0) {
		return negated ? '1 = 1' : '1 = 0';
	}

	if (params.length >= POSTGRES_MAX_PARAMETERS) {
		throw new RangeError('PostgreSQL queries cannot exceed 65535 bound parameters.');
	}

	if (
		values.length >= IN_ARRAY_THRESHOLD ||
		values.length > POSTGRES_MAX_PARAMETERS - params.length
	) {
		const placeholder = pushParam(dialect, params, postgresArrayText(values));

		return `${column} ${negated ? '<> ALL' : '= ANY'}(${placeholder})`;
	}

	const placeholders = values.map((value) => pushParam(dialect, params, value)).join(', ');

	return `${column}${negated ? ' NOT' : ''} IN (${placeholders})`;
}

export { buildInClause, IN_ARRAY_THRESHOLD, postgresArrayText, POSTGRES_MAX_PARAMETERS };
