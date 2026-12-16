import { fullTextColumns, fullTextConfig, type FullTextOptions } from '../fullText.ts';

import { ColumnDefinition, ForeignIdColumnDefinition } from './columnDefinition.ts';

type IndexKind = 'index' | 'unique' | 'partial' | 'uniquePartial' | 'fullText' | 'gin';

interface IndexDefinition {
	name?: string;
	columns: string[];
	kind: IndexKind;
	where?: string;
	order?: 'asc' | 'desc';
	concurrently?: boolean;
	config?: string;
}

interface TableForeignKeyDefinition {
	columns: string[];
	referencesTable: string;
	referencesColumns: string[];
	name?: string;
	onDelete?: 'cascade' | 'set null' | 'restrict';
}

interface TableCheckDefinition {
	expression: string;
	name?: string;
}

interface FullTextIndexOptions extends FullTextOptions {
	readonly name?: string;
	readonly concurrently?: boolean;
}

type BlueprintAction = 'create' | 'alter' | 'drop';

class Blueprint {
	readonly table: string;
	readonly action: BlueprintAction;
	readonly columns: ColumnDefinition[] = [];
	readonly indexes: IndexDefinition[] = [];
	readonly foreignKeys: TableForeignKeyDefinition[] = [];
	readonly checks: TableCheckDefinition[] = [];
	readonly droppedColumns: string[] = [];
	readonly droppedIndexes: string[] = [];

	constructor(table: string, action: BlueprintAction) {
		this.table = table;
		this.action = action;
	}

	id(name = 'id'): ColumnDefinition {
		const column = new ColumnDefinition(name, 'id');

		column.primary();
		column.autoIncrement = true;
		this.columns.push(column);

		return column;
	}

	/** Generated 64-bit primary key; does not change existing id() migrations. */
	bigId(name = 'id'): ColumnDefinition {
		const column = new ColumnDefinition(name, 'bigId');

		column.primary();
		column.autoIncrement = true;
		this.columns.push(column);

		return column;
	}

	string(name: string, length?: number): ColumnDefinition {
		if (length !== undefined && (!Number.isSafeInteger(length) || length <= 0)) {
			throw new Error('String length must be a positive safe integer.');
		}

		const column = new ColumnDefinition(name, 'string');

		column.length = length;
		column.notNullable();
		this.columns.push(column);

		return column;
	}

	/** Application-supplied UUID: native PostgreSQL UUID. */
	uuid(name: string): ColumnDefinition {
		const column = new ColumnDefinition(name, 'uuid');

		column.notNullable();
		this.columns.push(column);

		return column;
	}

	text(name: string): ColumnDefinition {
		const column = new ColumnDefinition(name, 'text');

		column.notNullable();
		this.columns.push(column);

		return column;
	}

	boolean(name: string): ColumnDefinition {
		const column = new ColumnDefinition(name, 'boolean');

		column.notNullable();
		this.columns.push(column);

		return column;
	}

	integer(name: string): ColumnDefinition {
		const column = new ColumnDefinition(name, 'integer');

		column.notNullable();
		this.columns.push(column);

		return column;
	}

	bigInteger(name: string): ColumnDefinition {
		const column = new ColumnDefinition(name, 'bigInteger');

		column.notNullable();
		this.columns.push(column);

		return column;
	}

	timestamp(name: string): ColumnDefinition {
		const column = new ColumnDefinition(name, 'timestamp');

		column.notNullable();
		this.columns.push(column);

		return column;
	}

	json(name: string): ColumnDefinition {
		const column = new ColumnDefinition(name, 'json');

		column.notNullable();
		this.columns.push(column);

		return column;
	}

	jsonb(name: string): ColumnDefinition {
		const column = new ColumnDefinition(name, 'jsonb');

		column.notNullable();
		this.columns.push(column);

		return column;
	}

	foreignId(name: string, type: 'integer' | 'bigint' = 'bigint'): ForeignIdColumnDefinition {
		const column = new ForeignIdColumnDefinition(name, type);

		this.columns.push(column);

		return column;
	}

	timestamps(): void {
		this.timestamp('created_at').defaultRaw('NOW()');
		this.timestamp('updated_at').defaultRaw('NOW()');
	}

	softDeletes(): void {
		this.timestamp('deleted_at').nullable();
	}

	dropColumn(name: string): void {
		this.droppedColumns.push(name);
	}

	dropSoftDeletes(): void {
		this.dropColumn('deleted_at');
		this.dropIndex(`idx_${this.table}_deleted_at`);
	}

	dropIndex(name: string): void {
		this.droppedIndexes.push(name);
	}

	unique(columns: string | string[], name?: string): void {
		this.indexes.push({
			name,
			columns: Array.isArray(columns) ? columns : [columns],
			kind: 'unique',
		});
	}

	foreignKey(
		columns: string[],
		referencesTable: string,
		referencesColumns: string[],
		options: { name?: string; onDelete?: 'cascade' | 'set null' | 'restrict' } = {},
	): void {
		if (!columns.length || columns.length !== referencesColumns.length) {
			throw new Error('Foreign key columns must be nonempty and match referenced columns.');
		}

		this.foreignKeys.push({
			columns: [...columns],
			referencesTable,
			referencesColumns: [...referencesColumns],
			...options,
		});
	}

	check(expression: string, name?: string): void {
		if (!expression.trim()) {
			throw new Error('Check expression must not be empty.');
		}

		this.checks.push({ expression, name });
	}

	/** Set transactional: false on a migration that builds an index concurrently. */
	index(
		columns: string | string[],
		options: { name?: string; order?: 'asc' | 'desc'; concurrently?: boolean } = {},
	): void {
		this.indexes.push({
			name: options.name,
			columns: Array.isArray(columns) ? columns : [columns],
			kind: 'index',
			order: options.order,
			...(options.concurrently ? { concurrently: true } : {}),
		});
	}

	partialIndex(
		columns: string | string[],
		where: string,
		nameOrOptions?: string | { name?: string; unique?: boolean },
	): void {
		const options =
			typeof nameOrOptions === 'string' ? { name: nameOrOptions } : (nameOrOptions ?? {});

		this.indexes.push({
			name: options.name,
			columns: Array.isArray(columns) ? columns : [columns],
			kind: options.unique ? 'uniquePartial' : 'partial',
			where,
		});
	}

	/** Set transactional: false on a migration that builds an index concurrently. */
	fullText(
		columns: string | readonly string[],
		nameOrOptions?: string | FullTextIndexOptions,
	): void {
		const options =
			typeof nameOrOptions === 'string'
				? { name: nameOrOptions }
				: nameOrOptions === undefined
					? {}
					: nameOrOptions;

		if (
			!options ||
			typeof options !== 'object' ||
			Array.isArray(options) ||
			Object.keys(options).some((key) => !['name', 'config', 'concurrently'].includes(key)) ||
			(options.name !== undefined &&
				(typeof options.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.name))) ||
			(options.concurrently !== undefined && typeof options.concurrently !== 'boolean')
		) {
			throw new TypeError('Invalid full text index options.');
		}

		this.indexes.push({
			name: options.name,
			columns: fullTextColumns(columns),
			kind: 'fullText',
			config: fullTextConfig(options.config),
			...(options.concurrently ? { concurrently: true } : {}),
		});
	}

	ginIndex(column: string, name?: string): void {
		this.indexes.push({
			name,
			columns: [column],
			kind: 'gin',
		});
	}
}

export type {
	BlueprintAction,
	FullTextIndexOptions,
	IndexDefinition,
	IndexKind,
	TableCheckDefinition,
	TableForeignKeyDefinition,
};
export { Blueprint };
