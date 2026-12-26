import { fullTextVector } from '../../fullText.ts';
import { postgresDialect } from '../../sqlDialects.ts';
import type { Blueprint, IndexDefinition } from '../blueprint.ts';
import type { ColumnDefinition } from '../columnDefinition.ts';

import { compileColumnType } from './grammar.ts';

/** A key marked in the catalog needs a name the comment can use. */
function crossDomainName(table: string, key: Blueprint['foreignKeys'][number]): string {
	return key.name ?? `${table}_${key.columns.join('_')}_fkey`;
}

function compileCrossDomainComments(blueprint: Blueprint): string[] {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	return blueprint.foreignKeys
		.filter((key) => key.acrossTenants)
		.map(
			(key) =>
				`COMMENT ON CONSTRAINT ${quoteIdentifier(crossDomainName(blueprint.table, key))} ON ${quoteIdentifier(blueprint.table)} IS 'strata:cross-domain'`,
		);
}

function compileTableConstraints(blueprint: Blueprint): string[] {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	const named = (name?: string) => (name ? `CONSTRAINT ${quoteIdentifier(name)} ` : '');

	const columns = (names: readonly string[]) => names.map(quoteIdentifier).join(', ');

	// A tenant-scoped key spans two columns, so it is a table constraint. SET NULL clears only
	// the reference column: the row keeps its tenant.
	const tenantKeys = blueprint.columns.flatMap((column) => {
		const key = column.foreignKey;

		if (!key?.tenantColumn) {
			return [];
		}

		const deletion =
			key.onDelete === 'set null'
				? ` ON DELETE SET NULL (${quoteIdentifier(column.name)})`
				: key.onDelete === 'cascade'
					? ' ON DELETE CASCADE'
					: '';

		return [
			`FOREIGN KEY (${columns([key.tenantColumn, column.name])}) REFERENCES ${quoteIdentifier(key.referencesTable)}(${columns([key.referencesTenantColumn ?? key.tenantColumn, key.referencesColumn])})${deletion}`,
		];
	});

	const primary = blueprint.primaryKey;

	if (primary && blueprint.columns.some((column) => column.isPrimary)) {
		throw new TypeError('Use either a table primary key or a primary column.');
	}

	return [
		...(primary ? [`PRIMARY KEY (${columns(primary)})`] : []),
		...tenantKeys,
		...blueprint.foreignKeys.map((key) => {
			const name = key.acrossTenants ? crossDomainName(blueprint.table, key) : key.name;

			const deletion = key.onDelete ? ` ON DELETE ${key.onDelete.toUpperCase()}` : '';

			return `${named(name)}FOREIGN KEY (${columns(key.columns)}) REFERENCES ${quoteIdentifier(key.referencesTable)}(${columns(key.referencesColumns)})${deletion}`;
		}),
		...blueprint.checks.map((check) => `${named(check.name)}CHECK (${check.expression})`),
	];
}

function compileCreateTable(blueprint: Blueprint): string[] {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	const table = quoteIdentifier(blueprint.table);

	const parts = blueprint.columns.map((column) => compileColumn(column, 'create'));

	for (const index of blueprint.indexes) {
		if (index.kind === 'unique') {
			const columns = index.columns.map((column) => quoteIdentifier(column)).join(', ');

			const name = index.name ? `CONSTRAINT ${quoteIdentifier(index.name)} ` : '';

			parts.push(`${name}UNIQUE (${columns})`);
		}
	}

	parts.push(...compileTableConstraints(blueprint));

	const statements = [
		`CREATE TABLE ${table} (\n  ${parts.join(',\n  ')}\n)`,
		...compileCrossDomainComments(blueprint),
	];

	for (const index of blueprint.indexes) {
		if (index.kind === 'unique' && index.columns.length === 1) {
			continue;
		}

		if (index.kind === 'index') {
			statements.push(compileIndex(blueprint.table, index));
		} else if (
			index.kind === 'partial' ||
			index.kind === 'uniquePartial' ||
			index.kind === 'gin' ||
			index.kind === 'fullText'
		) {
			statements.push(...compileSpecialIndex(blueprint.table, index));
		}
	}

	return statements;
}

function compileAlterTable(blueprint: Blueprint): string[] {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	const statements: string[] = [];

	const table = quoteIdentifier(blueprint.table);

	for (const column of blueprint.columns) {
		statements.push(
			`ALTER TABLE ${table}\nADD COLUMN IF NOT EXISTS ${compileColumn(column, 'alter')}`,
		);
	}

	for (const constraint of compileTableConstraints(blueprint)) {
		statements.push(`ALTER TABLE ${table} ADD ${constraint}`);
	}

	statements.push(...compileCrossDomainComments(blueprint));

	for (const columnName of blueprint.droppedColumns) {
		statements.push(`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${quoteIdentifier(columnName)}`);
	}

	for (const indexName of blueprint.droppedIndexes) {
		statements.push(compileDropIndex(blueprint.table, indexName));
	}

	for (const index of blueprint.indexes) {
		if (index.kind === 'index' || index.kind === 'unique') {
			statements.push(compileIndex(blueprint.table, index));
		} else {
			statements.push(...compileSpecialIndex(blueprint.table, index));
		}
	}

	return statements;
}

function compileDropTable(tableName: string): string[] {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	return [`DROP TABLE IF EXISTS ${quoteIdentifier(tableName)} CASCADE`];
}

function postgresStringLiteral(value: string): string {
	const quoted = value.replaceAll("'", "''");

	return quoted.includes('\\') ? `E'${quoted.replaceAll('\\', '\\\\')}'` : `'${quoted}'`;
}

function compileColumn(column: ColumnDefinition, mode: 'create' | 'alter'): string {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	const parts = [quoteIdentifier(column.name), compileColumnType(column)];

	if (column.isPrimary && mode === 'create') {
		parts.push('PRIMARY KEY');
	} else if (!column.isNullable) {
		parts.push('NOT NULL');
	} else if (column.isNullable) {
		parts.push('NULL');
	}

	if (column.defaultValue !== undefined) {
		parts.push(`DEFAULT ${column.defaultValue}`);
	}

	if (column.isUnique) {
		parts.push('UNIQUE');
	}

	if (column.allowedValues) {
		const members = column.allowedValues.map(postgresStringLiteral).join(', ');

		parts.push(`CHECK (${quoteIdentifier(column.name)} IN (${members}))`);
	}

	if (column.checkExpression) {
		parts.push(`CHECK (${column.checkExpression})`);
	}

	if (column.foreignKey && !column.foreignKey.tenantColumn) {
		const { referencesTable, referencesColumn, onDelete } = column.foreignKey;

		const reference = `${quoteIdentifier(referencesTable)}(${quoteIdentifier(referencesColumn)})`;

		let clause = `REFERENCES ${reference}`;

		if (onDelete === 'cascade') {
			clause += ' ON DELETE CASCADE';
		} else if (onDelete === 'set null') {
			clause += ' ON DELETE SET NULL';
		}

		parts.push(clause);
	}

	return parts.join(' ');
}

function compileIndex(tableName: string, index: IndexDefinition): string {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	const indexName = indexIdentifier(
		index.name ??
			defaultIndexBaseName(tableName, index.columns, index.kind === 'unique' ? 'unique' : 'index'),
	);

	const columns = index.columns
		.map((column) => {
			const quoted = quoteIdentifier(column);

			if (index.order === 'desc') {
				return `${quoted} DESC`;
			}

			return quoted;
		})
		.join(', ');

	const unique = index.kind === 'unique' ? 'UNIQUE ' : '';

	// A failed concurrent build can leave an invalid index. Never mark it applied on retry.
	const mode = index.concurrently ? 'CONCURRENTLY' : 'IF NOT EXISTS';

	return `CREATE ${unique}INDEX ${mode} ${quoteIdentifier(indexName)} ON ${quoteIdentifier(tableName)}(${columns})`;
}

function compileSpecialIndex(tableName: string, index: IndexDefinition): string[] {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	const indexName = indexIdentifier(
		index.name ?? defaultIndexBaseName(tableName, index.columns, index.kind),
	);

	const columns = index.columns.map((column) => quoteIdentifier(column)).join(', ');

	switch (index.kind) {
		case 'partial':
		case 'uniquePartial': {
			const unique = index.kind === 'uniquePartial' ? 'UNIQUE ' : '';

			return [
				`CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${quoteIdentifier(tableName)}(${columns}) WHERE ${index.where}`,
			];
		}
		case 'gin':
			return [
				`CREATE INDEX IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${quoteIdentifier(tableName)} USING GIN(${columns})`,
			];
		case 'fullText': {
			const vector = fullTextVector(index.columns, index.config, quoteIdentifier);

			const mode = index.concurrently ? 'CONCURRENTLY' : 'IF NOT EXISTS';

			return [
				`CREATE INDEX ${mode} ${quoteIdentifier(indexName)} ON ${quoteIdentifier(tableName)} USING GIN(${vector})`,
			];
		}
		default:
			return [];
	}
}

const MAX_IDENTIFIER_BYTES = 63;

function defaultIndexBaseName(tableName: string, columns: string[], kind: string): string {
	return `idx_${tableName}_${columns.join('_')}_${kind}`;
}

/**
 * Index names over PostgreSQL's 63-byte limit keep a prefix and a stable hash of the
 * whole name, so names that share a long prefix stay distinct. Creating and dropping an
 * index by the same name resolve to the same identifier.
 */
function indexIdentifier(name: string): string {
	const bytes = new TextEncoder().encode(name);

	if (bytes.length <= MAX_IDENTIFIER_BYTES) {
		return name;
	}

	const suffix = `_${new Bun.CryptoHasher('sha256').update(bytes).digest('hex').slice(0, 16)}`;

	return `${clipIdentifier(bytes, MAX_IDENTIFIER_BYTES - suffix.length)}${suffix}`;
}

/** The identifier PostgreSQL stores for a longer name: whole UTF-8 characters up to the byte limit. */
function clipIdentifier(bytes: Uint8Array, limit: number): string {
	// Stream decoding omits a partial UTF-8 code point at the byte boundary.
	return new TextDecoder().decode(bytes.subarray(0, limit), { stream: true });
}

function defaultIndexName(tableName: string, columns: string[], kind: string): string {
	return indexIdentifier(defaultIndexBaseName(tableName, columns, kind));
}

/** Drops the index created under `name`; a name over 63 bytes resolves to its hashed identifier. */
function compileDropIndex(tableName: string, name: string): string {
	const quoteIdentifier = postgresDialect.quoteIdentifier;

	// Validates both identifiers, so a name the create path would refuse is refused here too.
	quoteIdentifier(name);
	quoteIdentifier(tableName);

	return `DROP INDEX IF EXISTS ${quoteIdentifier(indexIdentifier(name))}`;
}

function compileBlueprint(blueprint: Blueprint): string[] {
	switch (blueprint.action) {
		case 'create':
			return compileCreateTable(blueprint);
		case 'alter':
			return compileAlterTable(blueprint);
		case 'drop':
			return compileDropTable(blueprint.table);
		default:
			throw new Error(`Unsupported blueprint action: ${blueprint.action satisfies never}`);
	}
}

export { compileBlueprint, defaultIndexBaseName, defaultIndexName, indexIdentifier };
