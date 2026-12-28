/**
 * What `model:sync` leaves to the developer. It rewrites `fields` only, because exposing a column
 * is a security decision, so it prints the lines that would expose each added column, rendered
 * as the generators render them, the files that write rows, and where a removed column is still
 * named.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import type { ColumnDescription } from './databaseInspection.ts';
import type { ModelSource } from './modelFiles.ts';
import { columnSpec } from './modelSchema.ts';
import { isImported } from './scaffold/imports.ts';
import { tsString } from './scaffold/literals.ts';
import {
	isExposed,
	isRequestField,
	memberRules,
	ownerEntry,
	presenterField,
	requestRules,
} from './scaffold/renderFields.ts';

/** Columns the framework maintains: no request sets them. */
const MAINTAINED = new Set(['workspace_id', 'created_at', 'updated_at', 'deleted_at']);

/** The files a generated feature spreads a model over, those of them that exist. */
function featureFiles(source: ModelSource, root: string) {
	const leaf = basename(source.file).replace(/\.tsx?$/, '');

	const models = join(root, 'src', 'models') + sep;

	// A model declared elsewhere has no group.
	const group = source.file.startsWith(models) ? dirname(source.file.slice(models.length)) : '';

	const http = join(root, 'src', 'http');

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
		presenter: found(http, 'resources', group, `${leaf}Resource.ts`),
		test: found(root, 'tests', 'feature', group, `${leaf}Resource.test.ts`),
	};
}

const local = (root: string, file: string) => relative(root, file).split(sep).join('/');

/** The lines that would expose `columns`, by the file each belongs in. */
function addedChecklist(
	source: ModelSource,
	columns: readonly ColumnDescription[],
	root: string,
	{
		workspaces = false,
		account = false,
	}: {
		/** The application isolates its rows by workspace. */
		readonly workspaces?: boolean;
		/** The model is that of the accounts, whose writes `$fillable` does not limit. */
		readonly account?: boolean;
	} = {},
): string[] {
	// updateProfile exposes nothing, and no write sets a column that the database computes.
	const added = columns.filter(
		({ name, generated }) => !MAINTAINED.has(name) && !(account && generated),
	);

	if (!added.length) {
		return [];
	}

	const listed = added.map(({ name }) => name).join(', ');

	if (account) {
		return [`  Change ${listed} with ${source.className}.updateProfile(id, values).`];
	}

	const files = featureFiles(source, root);

	const lines = [`  To expose ${listed}, add these lines yourself:`];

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

	section(
		source.file,
		'in static $fillable',
		requested.map(({ spec }) => `${tsString(spec.name)},`),
	);

	for (const [file, partial] of [
		[files.store, false],
		[files.update, true],
	] as const) {
		const rules = requested.map(({ column, spec }) => ({
			name: spec.name,
			list: requestRules(spec, partial || column.hasDefault === true),
		}));

		section(
			file,
			'in the rules',
			rules.map(({ name, list }) => `${name}: [${list.join(', ')}],`),
			{ names: ['rule'], from: '@getstrata/framework/validation' },
		);

		const members = workspaces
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
			{ names: ['activeWorkspaceMember'], from: '@getstrata/framework/auth' },
		);
	}

	// A computed column is read like any other, though no write sets it.
	const presented = specs
		.filter(({ spec }) => isExposed(spec))
		.map(({ spec }) => presenterField(spec));

	section(
		files.presenter,
		'in the resource',
		presented.map(({ entry }) => entry.trim()),
		presented.some(({ dates }) => dates)
			? { names: ['serializeDate'], from: '@getstrata/framework/http' }
			: undefined,
	);

	// Pasted lines rarely land the way the project's formatter lays them out.
	// Named files only: the rest of the project is not this command's to format.
	if (pasted.size) {
		lines.push(`  Then run: bun fmt ${[...pasted].join(' ')}`);
	}

	// What writes a row is the author's to complete; the type check names some of these.
	const writers = [
		files.factory,
		files.seeder,
		// Only the signed-in request names the account a row belongs to.
		...(ownerEntry(specs.map(({ spec }) => spec)) ? files.controllers : []),
		files.test,
	].flatMap((file) => (file ? [local(root, file)] : []));

	if (writers.length) {
		lines.push(`  These write rows and may need the new columns too: ${writers.join(', ')}`);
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

export { addedChecklist, removedReferences };
