/**
 * What `model:sync` leaves to the developer. It rewrites `fields` only, because exposing a column
 * is a security decision, so it prints the lines that would expose each added column, rendered
 * as the generators render them, and where a removed column is still named.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import { columnSamples } from './columnSamples.ts';
import type { ColumnDescription } from './databaseInspection.ts';
import type { ModelSource } from './modelFiles.ts';
import type { ColumnType, FieldSpec } from './scaffold/fields.ts';
import { isImported } from './scaffold/imports.ts';
import { escapeUnprintable, tsString } from './scaffold/literals.ts';
import {
	factoryValue,
	isExposed,
	isRequestField,
	memberRules,
	ownerEntry,
	presenterField,
	requestRules,
	testValue,
} from './scaffold/renderFields.ts';

/** Columns the framework maintains: no request sets them. */
const MAINTAINED = new Set(['tenant_id', 'created_at', 'updated_at', 'deleted_at']);

const BASE_TYPES: ReadonlyMap<string, ColumnType> = new Map([
	['smallint', 'integer'],
	['integer', 'integer'],
	['bigint', 'bigint'],
	['real', 'float'],
	['double precision', 'float'],
	['numeric', 'decimal'],
	['character varying', 'string'],
	['character', 'string'],
	['uuid', 'uuid'],
	['boolean', 'boolean'],
	['date', 'date'],
	['timestamp with time zone', 'timestamp'],
	['timestamp without time zone', 'timestamp'],
	['json', 'json'],
	['jsonb', 'json'],
	['bytea', 'binary'],
]);

/** The account a row belongs to, which only the signed-in request names. */
const isOwnerColumn = ({ name, references }: ColumnDescription) =>
	name === 'user_id' && references === 'users';

/** The column as the generators describe one. */
function columnSpec(column: ColumnDescription): FieldSpec {
	const values = column.labels?.length ? column.labels : undefined;

	const type = values ? 'enum' : (BASE_TYPES.get(column.base) ?? 'text');

	const [first, second] = [...(/\((\d+)(?:,(\d+))?\)/.exec(column.type)?.slice(1) ?? [])].map(
		(digits) => (digits === undefined ? undefined : Number(digits)),
	);

	return {
		name: column.name,
		type,
		nullable: column.nullable,
		unique: column.unique === true,
		index: false,
		...(values ? { values } : {}),
		...(isOwnerColumn(column) ? { owner: true } : {}),
		...(type === 'string' && first ? { length: first } : {}),
		...(type === 'decimal' && first ? { precision: first, scale: second ?? 0 } : {}),
	};
}

/** The files a generated feature spreads a model over, those of them that exist. */
function featureFiles(source: ModelSource, root: string) {
	const leaf = basename(source.file).replace(/\.tsx?$/, '');

	const models = join(root, 'src', 'models') + sep;

	// A module keeps its requests and presenter beside its model.
	const module = source.file.startsWith(models) ? undefined : dirname(dirname(source.file));

	const group = module ? '' : dirname(source.file.slice(models.length));

	const http = module ? join(module, 'http') : join(root, 'src', 'http');

	const found = (...path: string[]) => {
		const file = join(...path);

		return existsSync(file) ? file : undefined;
	};

	const request = (action: 'Store' | 'Update') =>
		found(http, 'requests', group, `${action}${leaf}Request.ts`);

	return {
		controllers: [`${leaf}Controller.ts`, `${leaf}WebController.ts`].flatMap(
			(name) => found(http, 'controllers', group, name) ?? [],
		),
		store: request('Store'),
		update: request('Update'),
		factory: found(root, 'src', 'db', 'factories', group, `${leaf}Factory.ts`),
		seeder: found(root, 'src', 'db', 'seeders', group, `${leaf}Seeder.ts`),
		presenter: module
			? found(module, 'resources.ts')
			: found(http, 'resources', group, `${leaf}Resource.ts`),
		test: found(root, 'tests', 'feature', group, `${leaf}Resource.test.ts`),
	};
}

const local = (root: string, file: string) => relative(root, file).split(sep).join('/');

/**
 * A factory's record type requires every attribute, and PostgreSQL refuses a write to a computed
 * column, so the type has to leave it out.
 */
function computedRecordType(
	factory: string | undefined,
	columns: readonly string[],
	root: string,
): string[] {
	if (!factory || !columns.length) {
		return [];
	}

	const [, name, declared = ''] =
		/^type (\w+Record) =([\s\S]*?);\n\n/m.exec(readFileSync(factory, 'utf8')) ?? [];

	const omitted = columns.map(tsString).join(' | ');

	if (!name) {
		return [
			`  ${local(root, factory)}: leave the computed column(s) ${omitted} out of the record type.`,
		];
	}

	return [
		`  ${local(root, factory)}, in place of type ${name}:`,
		`    type ${name} = Omit<${declared.replace(/\s+/g, ' ').trim()}, ${omitted}>;`,
	];
}

/** The lines that would expose `columns`, by the file each belongs in. */
function addedChecklist(
	source: ModelSource,
	columns: readonly ColumnDescription[],
	root: string,
	/** The application isolates its rows by workspace. */
	rls = false,
): string[] {
	const added = columns.filter(({ name }) => !MAINTAINED.has(name));

	if (!added.length) {
		return [];
	}

	const files = featureFiles(source, root);

	const lines = [
		`  To expose ${added.map(({ name }) => name).join(', ')}, add these lines yourself:`,
	];

	/** The files something is pasted into. */
	const pasted = new Set<string>();

	const section = (
		file: string | undefined,
		where: string,
		entries: readonly string[],
		imports?: { readonly names: readonly string[]; readonly from: string },
	) => {
		if (!file || !entries.length) {
			return;
		}

		// Only what the file does not import yet: a second import of a name does not compile.
		const names = imports?.names.filter((name) => !isImported(file, name)) ?? [];

		const needed = names.length ? ` (import ${names.join(', ')} from "${imports?.from}")` : '';

		pasted.add(local(root, file));
		lines.push(
			`  ${local(root, file)}, ${where}${needed}:`,
			...entries.flatMap((entry) => entry.split('\n').map((line) => `    ${line}`)),
		);
	};

	const specs = added.map((column) => ({ column, spec: columnSpec(column) }));

	const requested = specs.filter(({ column, spec }) => !column.generated && isRequestField(spec));

	const written = specs.filter(({ column }) => !column.generated);

	section(
		source.file,
		'in static $fillable',
		requested.map(({ spec }) => `${tsString(spec.name)},`),
	);

	for (const [file, partial] of [
		[files.store, false],
		[files.update, true],
	] as const) {
		const rules = requested.map(({ column, spec }) => {
			const list = requestRules(spec, partial || column.hasDefault === true);

			const own = columnSamples(column, spec).rules;

			// The leading rules say whether the field may be absent or null.
			const kept = list.findIndex((rule) => /^(required|nullable|present)\(/.test(rule)) + 1;

			return { name: spec.name, list: own ? [...list.slice(0, kept), ...own] : list };
		});

		const imports = [
			...new Set(rules.flatMap(({ list }) => list.map((rule) => rule.slice(0, rule.indexOf('('))))),
		].sort();

		section(
			file,
			'in the rules',
			rules.map(({ name, list }) => `${name}: [${list.join(', ')}],`),
			{ names: imports, from: '@getstrata/core/validation/rules' },
		);

		const members = rls
			? requested.filter(({ column }) => column.references === 'users').map(({ spec }) => spec.name)
			: [];

		// A second databaseRules() would not compile, and replacing the first would drop its rules.
		const declared = file !== undefined && /\bdatabaseRules\s*\(/.test(readFileSync(file, 'utf8'));

		section(
			file,
			declared ? 'in the object databaseRules() returns' : 'in the class body',
			members.length
				? declared
					? members.map((name) => `${name}: activeWorkspaceMember(),`)
					: [memberRules(members).replace(/^ {2}/gm, '')]
				: [],
			{ names: ['activeWorkspaceMember'], from: '@getstrata/bootstrap/membershipService' },
		);
	}

	/** A property line. A required reference has no known key, so it says it holds a stand-in. */
	const property = ({ column, spec }: (typeof specs)[number], sample: () => string) => {
		if (!column.references) {
			return `${spec.name}: ${sample()},`;
		}

		if (spec.nullable) {
			return `${spec.name}: null,`;
		}

		const key = ['integer', 'float'].includes(spec.type) ? '1' : '"1"';

		return `${spec.name}: ${key}, // TODO: the key of a ${escapeUnprintable(column.references)} record`;
	};

	const assignments = written.map((item) =>
		property(item, () => {
			const own = item.spec.nullable ? undefined : columnSamples(item.column, item.spec).factory;

			return own ?? factoryValue(item.spec, source.className);
		}),
	);

	const owner = ownerEntry(specs.map(({ spec }) => spec));

	// The web controller of a module lists records and creates none.
	for (const file of files.controllers.filter((file) =>
		/\bstore\s*\(/.test(readFileSync(file, 'utf8')),
	)) {
		section(
			file,
			'in store, which takes user beside input, in the second argument of create()',
			owner ? [`${owner},`] : [],
		);
	}

	section(files.factory, 'in the definition', assignments);
	const computed = computedRecordType(
		files.factory,
		specs.filter(({ column }) => column.generated).map(({ spec }) => spec.name),
		root,
	);

	if (files.factory && computed.length) {
		pasted.add(local(root, files.factory));
		lines.push(...computed);
	}

	section(files.seeder, 'in the values passed to create()', assignments);

	// A computed column is read like any other, though no write sets it.
	const presented = specs
		.filter(({ spec }) => isExposed(spec))
		.map(({ spec }) => presenterField(spec));

	section(
		files.presenter,
		'in the resource',
		presented.map(({ entry }) => entry.trim()),
		presented.some(({ dates }) => dates)
			? { names: ['serializeDate'], from: '@getstrata/core/http/resources' }
			: undefined,
	);

	for (const action of ['create', 'update'] as const) {
		section(
			files.test,
			`in const ${action === 'create' ? 'values' : 'changes'}`,
			requested.map((item) =>
				property(item, () => {
					const cleared = action === 'update' && item.spec.nullable;

					const own = cleared ? undefined : columnSamples(item.column, item.spec)[action];

					return own ?? testValue(item.spec)[action];
				}),
			),
		);
	}

	// Pasted lines rarely land the way the project's formatter lays them out.
	// Named files only: formatting the whole project would rewrite an applied migration.
	if (pasted.size) {
		lines.push(`  Then run: bun fmt ${[...pasted].join(' ')}`);
	}

	return lines;
}

/** Each line under `src/` and `tests/` that still names a removed column of this model. */
async function removedReferences(
	source: ModelSource,
	columns: readonly string[],
	root: string,
): Promise<string[]> {
	const own = Object.values(featureFiles(source, root));

	const lines: string[] = [];

	for (const column of columns) {
		const word = new RegExp(`\\b${column}\\b`);

		const found: string[] = [];

		for (const file of [
			...new Bun.Glob('{src,tests}/**/*.{ts,tsx}').scanSync({ cwd: root }),
		].sort()) {
			// Migrations are the history of the column, not a use of it.
			if (file.split(sep).includes('migrations')) {
				continue;
			}

			const path = join(root, file);

			const text = await Bun.file(path).text();

			// A column of the same name may belong to another model.
			if (path !== source.file && !own.includes(path) && !text.includes(source.className)) {
				continue;
			}

			for (const [index, line] of text.split('\n').entries()) {
				// The model's own field entry is what the sync removes.
				const entry = path === source.file && /^\s*\w+:\s*field\./.test(line);

				if (word.test(line) && !entry) {
					found.push(`    ${local(root, path)}:${index + 1}: ${line.trim()}`);
				}
			}
		}

		if (found.length) {
			lines.push(`  ${column} is still named here:`, ...found);
		}
	}

	return lines;
}

export { addedChecklist, columnSpec, isOwnerColumn, removedReferences };
