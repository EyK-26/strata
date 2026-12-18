import { dialectFor } from '../../dialect.ts';
import { fullTextVector } from '../../fullText.ts';
import type { Blueprint, IndexDefinition } from '../blueprint.ts';
import type { ColumnDefinition } from '../columnDefinition.ts';
import type { DatabaseDriver } from '../driver.ts';

import { compileColumnType } from './grammar.ts';

function compileTableConstraints(driver: DatabaseDriver, blueprint: Blueprint): string[] {
	const quoteIdentifier = dialectFor(driver).quoteIdentifier;

	const named = (name?: string) => (name ? `CONSTRAINT ${quoteIdentifier(name)} ` : '');

	const columns = (names: string[]) => names.map(quoteIdentifier).join(', ');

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
			`FOREIGN KEY (${columns([key.tenantColumn, column.name])}) REFERENCES ${quoteIdentifier(key.referencesTable)}(${columns([key.tenantColumn, key.referencesColumn])})${deletion}`,
		];
	});

	return [
		...tenantKeys,
		...blueprint.foreignKeys.map((key) => {
			const deletion = key.onDelete ? ` ON DELETE ${key.onDelete.toUpperCase()}` : '';

			return `${named(key.name)}FOREIGN KEY (${columns(key.columns)}) REFERENCES ${quoteIdentifier(key.referencesTable)}(${columns(key.referencesColumns)})${deletion}`;
		}),
		...blueprint.checks.map((check) => `${named(check.name)}CHECK (${check.expression})`),
	];
}

function compileCreateTable(driver: DatabaseDriver, blueprint: Blueprint): string[] {
	const quoteIdentifier = dialectFor(driver).quoteIdentifier;

	const table = quoteIdentifier(blueprint.table);

	const parts = blueprint.columns.map((column) => compileColumn(driver, column, 'create'));

	for (const index of blueprint.indexes) {
		if (index.kind === 'unique') {
			const columns = index.columns.map((column) => quoteIdentifier(column)).join(', ');

			const name = index.name ? `CONSTRAINT ${quoteIdentifier(index.name)} ` : '';

			parts.push(`${name}UNIQUE (${columns})`);
		}
	}

	parts.push(...compileTableConstraints(driver, blueprint));

	const statements = [`CREATE TABLE ${table} (\n  ${parts.join(',\n  ')}\n)`];

	for (const index of blueprint.indexes) {
		if (index.kind === 'unique' && index.columns.length === 1) {
			continue;
		}

		if (index.kind === 'index') {
			statements.push(compileIndex(driver, blueprint.table, index));
		} else if (
			index.kind === 'partial' ||
			index.kind === 'uniquePartial' ||
			index.kind === 'gin' ||
			index.kind === 'fullText'
		) {
			statements.push(...compileSpecialIndex(driver, blueprint.table, index));
		}
	}

	return statements;
}

function compileAlterTable(driver: DatabaseDriver, blueprint: Blueprint): string[] {
	const quoteIdentifier = dialectFor(driver).quoteIdentifier;

	const statements: string[] = [];

	const table = quoteIdentifier(blueprint.table);

	for (const column of blueprint.columns) {
		statements.push(
			`ALTER TABLE ${table}\nADD COLUMN IF NOT EXISTS ${compileColumn(driver, column, 'alter')}`,
		);
	}

	for (const constraint of compileTableConstraints(driver, blueprint)) {
		statements.push(`ALTER TABLE ${table} ADD ${constraint}`);
	}

	for (const columnName of blueprint.droppedColumns) {
		statements.push(`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${quoteIdentifier(columnName)}`);
	}

	for (const indexName of blueprint.droppedIndexes) {
		statements.push(compileDropIndex(driver, blueprint.table, indexName));
	}

	for (const index of blueprint.indexes) {
		if (index.kind === 'index' || index.kind === 'unique') {
			statements.push(compileIndex(driver, blueprint.table, index));
		} else {
			statements.push(...compileSpecialIndex(driver, blueprint.table, index));
		}
	}

	return statements;
}

function compileDropTable(driver: DatabaseDriver, tableName: string): string[] {
	const quoteIdentifier = dialectFor(driver).quoteIdentifier;

	return [`DROP TABLE IF EXISTS ${quoteIdentifier(tableName)} CASCADE`];
}

function compileColumn(
	driver: DatabaseDriver,
	column: ColumnDefinition,
	mode: 'create' | 'alter',
): string {
	const quoteIdentifier = dialectFor(driver).quoteIdentifier;

	const parts = [quoteIdentifier(column.name), compileColumnType(driver, column)];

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

function compileIndex(driver: DatabaseDriver, tableName: string, index: IndexDefinition): string {
	const quoteIdentifier = dialectFor(driver).quoteIdentifier;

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

function compileSpecialIndex(
	driver: DatabaseDriver,
	tableName: string,
	index: IndexDefinition,
): string[] {
	const quoteIdentifier = dialectFor(driver).quoteIdentifier;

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

function sqlLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Drops the index created under `name`. A name over 63 bytes resolves to its hashed
 * identifier. A database migrated before index names were hashed holds the name
 * PostgreSQL truncated instead: that index is dropped only when its own columns and kind
 * produce `name`. A truncated index produced by a different default name is left alone,
 * and one that cannot be verified is reported rather than dropped.
 */
function compileDropIndex(driver: DatabaseDriver, tableName: string, name: string): string {
	const quoteIdentifier = dialectFor(driver).quoteIdentifier;

	// Validates both identifiers: only ASCII letters, digits and underscores reach the SQL below.
	const quoted = quoteIdentifier(name);

	quoteIdentifier(tableName);
	const bytes = new TextEncoder().encode(name);

	if (bytes.length <= MAX_IDENTIFIER_BYTES) {
		return `DROP INDEX IF EXISTS ${quoted}`;
	}

	const truncated = clipIdentifier(bytes, MAX_IDENTIFIER_BYTES);

	const body = `DECLARE
  target_table regclass := to_regclass(quote_ident(${sqlLiteral(tableName)}));
  stored regclass;
  derived text;
  derivable boolean;
BEGIN
  SELECT i.indexrelid::regclass INTO stored FROM pg_index i
  WHERE i.indexrelid = to_regclass(quote_ident(${sqlLiteral(indexIdentifier(name))})) AND i.indrelid = target_table;
  IF stored IS NOT NULL THEN
    EXECUTE format('DROP INDEX %s', stored);
    RETURN;
  END IF;
  SELECT i.indexrelid::regclass INTO stored FROM pg_index i
  WHERE i.indexrelid = to_regclass(quote_ident(${sqlLiteral(truncated)})) AND i.indrelid = target_table;
  IF stored IS NULL THEN
    RETURN;
  END IF;
  SELECT bool_and(k.attnum > 0),
    'idx_' || ${sqlLiteral(tableName)} || '_' || string_agg(a.attname, '_' ORDER BY k.ord) || '_' ||
    CASE
      WHEN am.amname = 'gin' THEN 'gin'
      WHEN i.indpred IS NOT NULL AND i.indisunique THEN 'uniquePartial'
      WHEN i.indpred IS NOT NULL THEN 'partial'
      WHEN i.indisunique THEN 'unique'
      ELSE 'index'
    END
  INTO derivable, derived
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_am am ON am.oid = c.relam
  CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
  LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
  WHERE i.indexrelid = stored
  GROUP BY am.amname, i.indpred IS NOT NULL, i.indisunique;
  IF derivable AND derived = ${sqlLiteral(name)} THEN
    EXECUTE format('DROP INDEX %s', stored);
  ELSIF NOT derivable OR octet_length(derived) <= ${MAX_IDENTIFIER_BYTES} OR derived::name::text <> ${sqlLiteral(truncated)} THEN
    RAISE EXCEPTION 'dropIndex(%) found index % on %, created before long index names were hashed, and cannot verify it is the same index. Drop it by its stored name.',
      ${sqlLiteral(name)}, stored, target_table;
  END IF;
END`;

	return `DO $strata_drop_index$\n${body}\n$strata_drop_index$`;
}

function compileBlueprint(driver: DatabaseDriver, blueprint: Blueprint): string[] {
	switch (blueprint.action) {
		case 'create':
			return compileCreateTable(driver, blueprint);
		case 'alter':
			return compileAlterTable(driver, blueprint);
		case 'drop':
			return compileDropTable(driver, blueprint.table);
		default:
			throw new Error(`Unsupported blueprint action: ${blueprint.action satisfies never}`);
	}
}

export { compileBlueprint, defaultIndexName, indexIdentifier };
