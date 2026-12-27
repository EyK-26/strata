/** `belongsTo` fields: the related models they name, and the records a test needs from them. */
import { existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { Model } from '#core/database/model';
import { modelColumns, modelFieldKind, modelTable } from '#core/database/modelAuthoring';

import { findModelSources, type ModelSource } from '../modelFiles.ts';

import type { FieldSpec, ParsedField, RelatedModel } from './fields.ts';
import { factorySignature } from './makeFactory.ts';
import { tableDeclaration } from './tableDeclarations.ts';
import { toCamelCase, toPascalCase } from './utils.ts';

async function relatedModel(
	className: string,
	stem: string,
	sources: readonly ModelSource[],
	root: string,
): Promise<RelatedModel> {
	const [source, another] = sources.filter((candidate) => candidate.className === className);

	if (!source) {
		throw new Error(
			`${stem}:belongsTo needs the model ${className}, which does not exist. Generate it first: bun strata make:model ${className} -a.`,
		);
	}

	if (another) {
		throw new Error(
			`${stem}:belongsTo is ambiguous: ${source.file} and ${another.file} both declare ${className}.`,
		);
	}

	const { name: table, primaryKey: key } = modelTable(source.model);

	const keyType = modelFieldKind(source.model, key);

	if (!keyType) {
		throw new Error(`${className} has no number or string primary key to reference.`);
	}

	const declared = await tableDeclaration(table, key, root);

	// The framework's own name for the account directory: membership queries read it.
	const accountDirectory = table === 'users';

	// Fails closed: a parent that looks tenant-owned keeps the reference inside the tenant, and
	// only the account directory is ever referenced across tenants.
	const hasTenant = Object.hasOwn(modelColumns(source.model), 'tenant_id');

	const tenantColumn = accountDirectory
		? undefined
		: (declared.tenantColumn ?? (hasTenant ? 'tenant_id' : undefined));

	if (!accountDirectory && !tenantColumn && (declared.isolated || declared.unreadable)) {
		throw new Error(
			`${stem}:belongsTo cannot tell whether ${table} is tenant-isolated: ${declared.decidedBy} applies row-level security in a way that names no tenant column for it. If each row belongs to a workspace, declare the column on ${className} or state it with COMMENT ON POLICY tenant_isolation ON ${table} IS 'strata:tenant-column=<column>'. Or write the reference in a migration yourself. If every workspace shares ${table}, run this statement in a migration:\n  COMMENT ON TABLE ${table} IS 'strata:shared';`,
		);
	}

	const column = declared.keyColumn ?? (keyType === 'number' ? 'integer' : undefined);

	const reference = `${stem}:belongsTo cannot reference ${className}.${key}`;

	if (!column) {
		throw new Error(
			`${reference}: no migration creates ${table} with a ${key} column of type integer, bigint, uuid or text.`,
		);
	}

	if ((column === 'integer') !== (keyType === 'number')) {
		throw new Error(
			`${reference}: it is declared field.${keyType}() but its column is ${column}. Declare it field.${column === 'integer' ? 'number' : 'string'}().`,
		);
	}

	return {
		className,
		file: source.file,
		table,
		key,
		keyType,
		column,
		accountDirectory,
		...(tenantColumn ? { tenantColumn } : {}),
	};
}

/** The model being generated, which a field of its own may reference. */
interface SelfModel {
	readonly className: string;
	/** The model file's path segments, relative to the application. */
	readonly segments: readonly string[];
	readonly table: string;
	readonly key: string;
	readonly keyType: 'number' | 'string';
	/** Its rows belong to a tenant. */
	readonly tenant: boolean;
}

function selfModel(self: SelfModel, root: string): RelatedModel {
	const { className, segments, table, key, keyType, tenant } = self;

	return {
		className,
		file: join(root, ...segments),
		table,
		key,
		keyType,
		column: keyType === 'number' ? 'integer' : 'text',
		accountDirectory: false,
		...(tenant ? { tenantColumn: 'tenant_id' } : {}),
	};
}

/** Give every `belongsTo` field its accessor and target. */
async function resolveFields(
	parsed: readonly ParsedField[],
	{ self, root = process.cwd() }: { self?: SelfModel; root?: string } = {},
): Promise<FieldSpec[]> {
	const sources = parsed.some(({ belongsTo }) => belongsTo) ? await findModelSources(root) : [];

	const columns = new Set(parsed.map(({ name }) => name));

	return Promise.all(
		parsed.map(async ({ belongsTo, target, ...spec }) => {
			if (!belongsTo) {
				return spec;
			}

			const method = toCamelCase(belongsTo);

			if (method in Model.prototype || columns.has(method)) {
				throw new Error(
					`Relation ${method} collides with a model method or column; name the belongsTo field differently.`,
				);
			}

			const className = target ?? toPascalCase(belongsTo);

			const isSelf = className === self?.className;

			if (isSelf && !spec.nullable) {
				throw new Error(
					`${belongsTo}:belongsTo references ${className} itself, so the first record has no parent: declare it ${belongsTo}:belongsTo:${className}?.`,
				);
			}

			const related =
				isSelf && self
					? selfModel(self, root)
					: await relatedModel(className, belongsTo, sources, root);

			return {
				...spec,
				// The referencing column is whatever the parent's key column is.
				type: related.column,
				relation: { method, related, ...(isSelf ? { self: true } : {}) },
				...(method === 'user' && related.accountDirectory ? { owner: true } : {}),
			};
		}),
	);
}

/** A parent record the generated test creates before the record under test. */
interface ParentFixture {
	readonly related: RelatedModel;
	/** Its generated factory, which knows a valid record; without one, `values` builds it. */
	readonly factory?: { readonly file: string; readonly tenant: boolean };
	readonly values: readonly (readonly [string, string])[];
	/** Parents of the parent, by the column that references them, in the factory's order. */
	readonly parents: readonly (readonly [string, ParentFixture])[];
	/** Its `user_id` may be null, so a record made from the required columns has no owner. */
	readonly optionalOwner: boolean;
}

/** `src/models/<group>/Name.ts` has its factory in `src/db/factories/<group>/NameFactory.ts`. */
async function generatedFactory(related: RelatedModel, root: string) {
	const models = join(root, 'src', 'models') + sep;

	if (!related.file.startsWith(models)) {
		return undefined;
	}

	const group = dirname(related.file.slice(models.length));

	const leaf = related.file.slice(related.file.lastIndexOf(sep) + 1, -'.ts'.length);

	const file = join(root, 'src', 'db', 'factories', group, `${leaf}Factory.ts`);

	if (!existsSync(file)) {
		return undefined;
	}

	const signature = factorySignature(await Bun.file(file).text(), related.className);

	if (signature === 'unreadable') {
		console.warn(
			`The "// strata:factory" line of ${relative(root, file)} cannot be read; the test builds ${related.className} from its required columns instead.`,
		);

		return undefined;
	}

	return signature && { file, ...signature };
}

/** The model each `belongsTo` of a model file names, by its column. */
async function declaredParents(file: string): Promise<Map<string, string>> {
	const source = await Bun.file(file).text();

	return new Map(
		[...source.matchAll(/this\.belongsTo\(\s*([A-Za-z_]\w*)\s*,\s*["'](\w+)["']/g)].map(
			([, model = '', column = '']) => [column, model],
		),
	);
}

const VALUES = {
	string: 'crypto.randomUUID()',
	number: '1',
	boolean: 'true',
	date: '"2026-01-02"',
	timestamp: 'new Date().toISOString()',
	json: '{}',
	binary: 'new Uint8Array([1])',
} as const;

/**
 * A value for a column the model reads as a string and the database holds to more: the first of
 * an enum, a number for a decimal or a bigint.
 */
function constrainedValue(definition: string, column: string): string | undefined {
	const [, method, first] =
		new RegExp(
			`\\.(enum|decimal|bigInteger)\\(\\s*["']${column}["'](?:\\s*,\\s*\\[\\s*("[^"]*"|'[^']*'))?`,
		).exec(definition) ?? [];

	return method === 'enum' ? first : method && '"0"';
}

async function parentFixtures(
	fields: readonly FieldSpec[],
	root = process.cwd(),
): Promise<(readonly [string, ParentFixture])[]> {
	if (!fields.some(({ relation }) => relation)) {
		return [];
	}

	const sources = await findModelSources(root);

	const fixture = async (
		related: RelatedModel,
		seen: ReadonlySet<string>,
	): Promise<ParentFixture> => {
		// The test signs in as a user it creates: that one serves.
		if (related.accountDirectory) {
			return { related, values: [], parents: [], optionalOwner: false };
		}

		const parent = async (column: string, className: string) =>
			[
				column,
				await fixture(
					await relatedModel(className, className, sources, root),
					new Set([...seen, className]),
				),
			] as const;

		const source = sources.find(
			({ file, className }) => file === related.file && className === related.className,
		);

		const columns = source ? modelColumns(source.model) : {};

		const optionalOwner = columns.user_id?.nullable === true;

		const factory = await generatedFactory(related, root);

		if (factory) {
			const parents = await Promise.all(
				factory.parents.map(([column, className]) => parent(column, className)),
			);

			return { related, factory, values: [], parents, optionalOwner };
		}

		const named = source ? await declaredParents(source.file) : new Map<string, string>();

		const values: (readonly [string, string])[] = [];

		const parents: (readonly [string, ParentFixture])[] = [];

		const { definition = '' } = await tableDeclaration(related.table, related.key, root);

		for (const [name, { type, nullable }] of Object.entries(columns)) {
			const generated =
				// The database assigns numeric keys.
				(name === related.key && (related.column === 'integer' || related.column === 'bigint')) ||
				['tenant_id', 'created_at', 'updated_at'].includes(name);

			if (generated || nullable) {
				continue;
			}

			const stem = named.get(name) ?? (name.endsWith('_id') ? toPascalCase(name.slice(0, -3)) : '');

			if (stem && !seen.has(stem) && sources.some(({ className }) => className === stem)) {
				parents.push(await parent(name, stem));
			} else {
				values.push([name, constrainedValue(definition, name) ?? VALUES[type]]);
			}
		}

		return { related, values, parents, optionalOwner };
	};

	return Promise.all(
		fields.flatMap(({ name, relation }) =>
			relation && !relation.self
				? [
						fixture(relation.related, new Set([relation.related.className])).then(
							(parent) => [name, parent] as const,
						),
					]
				: [],
		),
	);
}

export type { ParentFixture, SelfModel };
export { parentFixtures, resolveFields };
