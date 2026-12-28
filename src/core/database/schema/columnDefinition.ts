type ColumnKind =
	| 'id'
	| 'bigId'
	| 'uuid'
	| 'string'
	| 'text'
	| 'boolean'
	| 'integer'
	| 'bigInteger'
	| 'decimal'
	| 'float'
	| 'date'
	| 'time'
	| 'enum'
	| 'binary'
	| 'timestamp'
	| 'json';

export interface ForeignKeyOptions {
	referencesTable: string;
	referencesColumn: string;
	onDelete?: 'cascade' | 'set null' | 'restrict';
	/** The key pairs `workspace_id` on both tables. */
	withWorkspace?: boolean;
}

class ColumnDefinition {
	readonly name: string;
	kind: ColumnKind;
	length?: number;
	precision?: number;
	scale?: number;
	allowedValues?: readonly string[];
	isNullable = false;
	isPrimary = false;
	isUnique = false;
	autoIncrement = false;
	defaultValue?: string;
	checkExpression?: string;
	foreignKey?: ForeignKeyOptions;

	constructor(name: string, kind: ColumnKind) {
		this.name = name;
		this.kind = kind;
	}

	nullable(): this {
		this.isNullable = true;

		return this;
	}

	notNullable(): this {
		this.isNullable = false;

		return this;
	}

	default(value: string | number | boolean): this {
		if (typeof value === 'boolean') {
			this.defaultValue = value ? 'TRUE' : 'FALSE';

			return this;
		}

		if (typeof value === 'number') {
			this.defaultValue = String(value);

			return this;
		}

		this.defaultValue = `'${value.replace(/'/g, "''")}'`;

		return this;
	}

	defaultRaw(expression: string): this {
		this.defaultValue = expression;

		return this;
	}

	unique(): this {
		this.isUnique = true;

		return this;
	}

	primary(): this {
		this.isPrimary = true;

		return this;
	}

	check(expression: string): this {
		this.checkExpression = expression;

		return this;
	}
}

class ForeignIdColumnDefinition extends ColumnDefinition {
	constructor(name: string, type: 'integer' | 'bigint') {
		super(name, type === 'bigint' ? 'bigInteger' : 'integer');
		this.notNullable();
	}

	references(table: string, column = 'id'): this {
		this.foreignKey = {
			referencesTable: table,
			referencesColumn: column,
		};

		return this;
	}

	constrained(table?: string): this {
		const referencesTable = table ?? inferReferencedTable(this.name);

		return this.references(referencesTable);
	}

	/**
	 * A workspace-scoped foreign key: (workspace_id, this column) references the parent's
	 * (workspace_id, id), so a row can only point at a parent of its own workspace. PostgreSQL checks
	 * and cascades foreign keys without row-level security; a single-column key lets one workspace
	 * link to, probe for and cascade-delete another workspace's rows. The parent needs
	 * `UNIQUE (workspace_id, id)` (`table.unique(['workspace_id', 'id'])`).
	 */
	constrainedToWorkspace(table?: string): this {
		if (this.name === 'workspace_id') {
			throw new Error('A workspace-scoped foreign key needs a column besides workspace_id.');
		}

		this.foreignKey = {
			referencesTable: table ?? inferReferencedTable(this.name),
			referencesColumn: 'id',
			withWorkspace: true,
		};

		return this;
	}

	cascadeOnDelete(): this {
		if (!this.foreignKey) {
			throw new Error(`Foreign key is not defined for column ${this.name}`);
		}

		this.foreignKey.onDelete = 'cascade';

		return this;
	}

	nullOnDelete(): this {
		if (!this.foreignKey) {
			throw new Error(`Foreign key is not defined for column ${this.name}`);
		}

		this.foreignKey.onDelete = 'set null';

		return this;
	}
}

export function inferReferencedTable(columnName: string): string {
	if (!columnName.endsWith('_id')) {
		throw new Error(`Cannot infer referenced table from column ${columnName}`);
	}

	return columnName.slice(0, -3);
}

export type { ColumnKind };
export { ColumnDefinition, ForeignIdColumnDefinition };
