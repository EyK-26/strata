import { UnsupportedSchemaFeatureError } from '@getstrata/core/database/errors';

import type { Blueprint } from '../blueprint.ts';
import type { ColumnDefinition } from '../columnDefinition.ts';
import type { DatabaseDriver } from '../driver.ts';

interface Grammar {
	readonly driver: DatabaseDriver;
	compile(blueprint: Blueprint): string[];
}

function compileColumnType(driver: DatabaseDriver, column: ColumnDefinition): string {
	switch (column.kind) {
		case 'bigId':
			return 'BIGSERIAL';
		case 'id':
			return 'SERIAL';
		case 'string':
			return column.length ? `VARCHAR(${column.length})` : 'TEXT';
		case 'uuid':
			if (column.autoIncrement) {
				throw new UnsupportedSchemaFeatureError('auto-increment UUID columns', driver);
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
