/** What an application's migrations declare about one table, read without a database. */
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** The column a reference to a key must be, by what the key column is. */
type KeyColumn = 'integer' | 'bigint' | 'uuid' | 'text';

interface TableDeclaration {
	/** A migration creates the table. */
	readonly created: boolean;
	/** The create statement, from the table's name up to the next table. */
	readonly definition?: string;
	/** The key column's type, when the create statement states one that can be referenced. */
	readonly keyColumn?: KeyColumn;
	/** A migration enables row-level security on the table, in a form read here. */
	readonly isolated: boolean;
	/** The column its policy isolates rows by, when a migration states it. */
	readonly tenantColumn?: string;
	/** A migration names the table beside row-level security that cannot be read here. */
	readonly unreadable: boolean;
	/** The migration behind `isolated` or `unreadable`, relative to the application. */
	readonly decidedBy?: string;
}

/** Schema builder methods by the column they make. `id` and `bigId` may leave the name out. */
const BUILDER_COLUMNS: Record<string, KeyColumn> = {
	id: 'integer',
	bigId: 'bigint',
	integer: 'integer',
	bigInteger: 'bigint',
	foreignId: 'bigint',
	uuid: 'uuid',
	text: 'text',
	string: 'text',
};

const SQL_COLUMNS: Record<string, KeyColumn> = {
	SERIAL: 'integer',
	INTEGER: 'integer',
	INT: 'integer',
	SMALLINT: 'integer',
	SMALLSERIAL: 'integer',
	BIGSERIAL: 'bigint',
	BIGINT: 'bigint',
	UUID: 'uuid',
	TEXT: 'text',
	VARCHAR: 'text',
	CHARACTER: 'text',
};

/** `table` must be a plain identifier: it becomes part of a pattern. */
function createStatement(table: string): RegExp {
	return new RegExp(
		`(?:\\b(?:create|createTenantTable)\\(\\s*["'\`]${table}["'\`]|\\bCREATE TABLE (?:IF NOT EXISTS )?(?:public\\.)?"?${table}"?(?![\\w"]))`,
		'i',
	);
}

function keyColumnIn(definition: string, key: string): KeyColumn | undefined {
	for (const [, method = '', named, rest = ''] of definition.matchAll(
		/\.(id|bigId|integer|bigInteger|foreignId|uuid|text|string)\(\s*(?:["']([^"']*)["'])?([^)]*)/g,
	)) {
		if ((named ?? (method.endsWith('d') && method !== 'uuid' ? 'id' : undefined)) === key) {
			return method === 'foreignId' && rest.includes('integer')
				? 'integer'
				: BUILDER_COLUMNS[method];
		}
	}

	const sql = new RegExp(`(?:[(,\\s]|\\\\n)"?${key}"?\\s+([A-Za-z]+)`).exec(definition)?.[1];

	return sql ? SQL_COLUMNS[sql.toUpperCase()] : undefined;
}

/**
 * A migration's code without its comments. The transpiler tells a comment from a string that only
 * looks like one (`"src/*"`), which no pattern over the text does. Whole-line SQL comments inside
 * its statements go too. A file that does not parse comes back as written, marked so: nothing in
 * it can be told from a comment.
 */
function readMigration(source: string): { code: string; parsed: boolean } {
	let code = source;

	let parsed = true;

	try {
		code = new Bun.Transpiler({ loader: 'ts' }).transformSync(source);
	} catch {
		parsed = false;
	}

	return { code: code.replace(/^\s*--.*$/gm, ''), parsed };
}

const ROW_SECURITY = /\bROW\s+LEVEL\s+SECURITY\b|\b(?:enableTenantRls|createTenantTable)\s*\(/i;

const names = (source: string, table: string) =>
	new RegExp(`(?<![\\w])${table}(?![\\w])`).test(source);

/** A statement about row-level security that names its table outright. */
const LITERAL_STATEMENTS = [
	/\b(?:enableTenantRls|createTenantTable)\(\s*(["'`])\w+\1/g,
	/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\.)?"?[A-Za-z_]\w*"?(?=\s)[^;`'"]*?\bROW\s+LEVEL\s+SECURITY/gi,
];

/** The top-level arguments of the call whose `(` ends just before `from`. */
function callArguments(source: string, from: number): string[] {
	const found: string[] = [];

	let depth = 0;

	let quote = '';

	let start = from;

	for (let index = from; index < source.length; index++) {
		const character = source[index] ?? '';

		if (quote) {
			if (character === '\\') {
				index++;
			} else if (character === quote) {
				quote = '';
			}
		} else if ('"\'`'.includes(character)) {
			quote = character;
		} else if ('([{'.includes(character)) {
			depth++;
		} else if (depth === 0 && (character === ',' || character === ')')) {
			found.push(source.slice(start, index).trim());
			start = index + 1;

			if (character === ')') {
				break;
			}
		} else if (')]}'.includes(character)) {
			depth--;
		}
	}

	return found.filter(Boolean);
}

const literal = (text: string | undefined) => /^(["'`])(\w+)\1$/.exec(text ?? '')?.[2];

/** What one migration says about row-level security on `table`. */
function isolation(source: string, table: string) {
	const quoted = `["'\`]${table}["'\`]`;

	const argumentsFor = (name: string) =>
		[...source.matchAll(new RegExp(`\\b${name}\\((?=\\s*${quoted})`, 'g'))].map((match) =>
			callArguments(source, match.index + match[0].length),
		);

	const [helper] = argumentsFor('enableTenantRls');

	const [created] = argumentsFor('createTenantTable');

	const sql = `(?:"?public"?\\.)?"?${table}"?`;

	const altered = new RegExp(
		`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${sql}(?=\\s)[^;\`'"]*?(?<!\\bNO\\s+)\\b(?:ENABLE|FORCE)\\s+ROW\\s+LEVEL\\s+SECURITY`,
		'i',
	).test(source);

	const commented = new RegExp(`\\bON\\s+${sql}\\s+IS\\s+'strata:tenant-column=(\\w+)'`, 'i').exec(
		source,
	)?.[1];

	const stated = helper
		? (literal(helper[1]) ?? 'tenant_id')
		: created
			? (literal(created[2]) ?? 'tenant_id')
			: commented;

	const rest = LITERAL_STATEMENTS.reduce((text, pattern) => text.replace(pattern, ''), source);

	return {
		isolated: Boolean(helper || created || altered),
		tenantColumn: stated,
		// A loop or a variable names its table somewhere else in the file.
		unreadable: ROW_SECURITY.test(rest) && names(source, table),
	};
}

async function tableDeclaration(
	table: string,
	key: string,
	root = process.cwd(),
): Promise<TableDeclaration> {
	const directory = join(root, 'src', 'db', 'migrations');

	const declaration: {
		-readonly [Key in keyof TableDeclaration]: TableDeclaration[Key];
	} = { created: false, isolated: false, unreadable: false };

	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !existsSync(directory)) {
		return declaration;
	}

	const files = [...new Bun.Glob('*.ts').scanSync({ cwd: directory, absolute: true })].sort();

	// Said outright by a migration, which outweighs a statement nobody can attribute.
	let shared = false;

	for (const file of files) {
		const { code: source, parsed } = readMigration(await Bun.file(file).text());

		// A later migration may enable the policy or state its column.
		const found = parsed
			? isolation(source, table)
			: {
					isolated: false,
					tenantColumn: undefined,
					unreadable: ROW_SECURITY.test(source) && names(source, table),
				};

		if (found.isolated || found.unreadable) {
			declaration.decidedBy ??= relative(root, file).split(sep).join('/');
		}

		declaration.isolated ||= found.isolated;
		declaration.unreadable ||= found.unreadable;
		shared ||=
			parsed &&
			new RegExp(
				`\\bON\\s+TABLE\\s+(?:"?public"?\\.)?"?${table}"?\\s+IS\\s+'strata:shared'`,
				'i',
			).test(source);
		declaration.tenantColumn ??= found.tenantColumn;

		const create = declaration.created ? null : createStatement(table).exec(source);

		if (!create) {
			continue;
		}

		const after = source.slice(create.index + create[0].length);

		// Up to the next table's statement.
		const end = after.search(/\bschema\.\w+\(|\bCREATE TABLE\b/i);

		declaration.created = true;
		declaration.definition = end < 0 ? after : after.slice(0, end);
		declaration.keyColumn = keyColumnIn(declaration.definition, key);
	}

	// A table with a tenant column is tenant-owned whatever else is said of it.
	if (shared && !declaration.tenantColumn) {
		declaration.isolated = false;
		declaration.unreadable = false;
	}

	return declaration;
}

export type { KeyColumn, TableDeclaration };
export { tableDeclaration };
