/** The model class every generator writes. */
import { dirname, join, relative, sep } from 'node:path';

import type { FieldSpec } from './fields.ts';
import { tsString } from './literals.ts';
import { fieldSource, type ModelEntry } from './renderFields.ts';

/** The quoted import specifier of the file `to`, from the file `from`. */
function importPath(from: string, to: string): string {
	const path = relative(dirname(from), to).split(sep).join('/');

	return tsString(path.startsWith('../') ? path : `./${path}`);
}

interface ModelSourceOptions {
	readonly className: string;
	/** The model file's path segments, relative to the application. */
	readonly segments: readonly string[];
	readonly table: string;
	readonly key: string;
	readonly entries: readonly ModelEntry[];
	readonly fillable: readonly string[];
	readonly timestamps: boolean;
	/** Resolved `belongsTo` fields become relation methods. */
	readonly fields?: readonly FieldSpec[];
	readonly softDeletes?: boolean;
	/** Order lists by the key, as a module's model does. */
	readonly ordered?: boolean;
	/** Lines kept in the fields block that declare nothing. */
	readonly comments?: readonly string[];
}

function renderModel(options: ModelSourceOptions): string {
	const file = join(process.cwd(), ...options.segments);

	const relations = (options.fields ?? []).flatMap(({ name, relation }) =>
		relation ? [{ column: name, ...relation }] : [],
	);

	const imports = [
		...new Map(
			relations
				.filter(({ related }) => related.className !== options.className)
				.map(({ related }) => [
					related.className,
					`import { ${related.className} } from ${importPath(file, related.file)};`,
				]),
		).values(),
	];

	const fields = [
		...options.entries.map(
			({ name, type, nullable, encrypted }) =>
				`    ${name}: ${fieldSource(type, nullable, encrypted)},`,
		),
		...(options.comments ?? []).map((comment) => `    // ${comment}`),
	];

	const extra = [
		...(options.ordered
			? [`\n  defaultOrderBy: { column: ${tsString(options.key)}, direction: "ASC" },`]
			: []),
		...(options.softDeletes ? ['\n  softDeletes: true,'] : []),
	].join('');

	const methods = relations
		.map(
			({ method, column, related }) => `
  ${method}() {
    return this.belongsTo(${related.className}, ${tsString(column)});
  }
`,
		)
		.join('');

	const helpers = options.entries.some((entry) => entry.encrypted)
		? 'defineModel, encrypted, field'
		: 'defineModel, field';

	return `import { ${helpers} } from "@getstrata/framework/model";
${imports.map((line) => `${line}\n`).join('')}
export class ${options.className} extends defineModel({
  table: ${tsString(options.table)},${options.key === 'id' ? '' : `\n  primaryKey: ${tsString(options.key)},`}
  fields: {
${fields.join('\n')}
  },${extra}
}) {
  static $fillable = [${options.fillable.map(tsString).join(', ')}] as const;
  static $timestamps = ${options.timestamps};
${methods}}
`;
}

export { importPath, renderModel };
