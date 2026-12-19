import { UnsupportedSchemaFeatureError } from '@getstrata/core/database/errors';

import type { Blueprint } from '../blueprint.ts';
import type { ColumnDefinition } from '../columnDefinition.ts';

interface Grammar {
	compile(blueprint: Blueprint): string[];
}

function compileColumnType(column: ColumnDefinition): string {
	switch (column.kind) {
		case 'bigId':
			return 'BIGSERIAL';
		case 'id':
			return 'SERIAL';
		case 'string':
			return column.length ? `VARCHAR(${column.length})` : 'TEXT';
		case 'uuid':
			if (column.autoIncrement) {
				throw new UnsupportedSchemaFeatureError('auto-increment UUID columns', 'pgsql');
			}

			return 'UUID';
		case 'text':
			return 'TEXT';
		case 'boolean':
			return 'BOOLEAN';
		case 'integer':
			return 'INTEGER';
		case 'bigInteger':
		case 'foreignId':
			return 'BIGINT';
		case 'decimal':
			return column.precision === undefined
				? 'NUMERIC'
				: `NUMERIC(${column.precision}, ${column.scale ?? 0})`;
		case 'float':
			return column.precision === undefined ? 'DOUBLE PRECISION' : `FLOAT(${column.precision})`;
		case 'date':
			return 'DATE';
		case 'time':
			return 'TIME';
		case 'enum':
			return 'TEXT';
		case 'binary':
			return 'BYTEA';
		case 'timestamp':
			return 'TIMESTAMPTZ';
		case 'json':
		case 'jsonb':
			return 'JSONB';
		default:
			throw new Error(`Unsupported column kind: ${column.kind satisfies never}`);
	}
}

export type { Grammar };
export { compileColumnType };
