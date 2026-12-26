import { pluralize } from '#core/database/inflection';

import { type FieldSpec, NAME_FIELD } from './fields.ts';
import { type Audience, policyActions, policyImports } from './makePolicy';
import { ownerEntry } from './renderFields.ts';
import { renderModuleHttp, renderModuleManifest, renderModuleWebScaffold } from './renderModule';
import { renderTableMigration } from './renderTableMigration';
import { RLS_MODULE_TABLE_PREFIX } from './utils';

interface RlsModuleNames {
	moduleSlug: string;
	moduleName: string;
	moduleIdentifier: string;
	withWeb?: boolean;
	/** Whom the policy lets act, and for `owner` the column that names them. */
	allow?: Audience;
	ownerColumn?: string | undefined;
}

const rlsModuleTable = (moduleSlug: string) =>
	`${RLS_MODULE_TABLE_PREFIX}${moduleSlug.replaceAll('-', '_')}`;

function renderRlsModuleScaffold(
	{
		moduleSlug,
		moduleName,
		moduleIdentifier,
		withWeb = false,
		allow = 'admins',
		ownerColumn: column,
	}: RlsModuleNames,
	migrationName: string,
	fields: readonly FieldSpec[] = [NAME_FIELD],
) {
	const table = rlsModuleTable(moduleSlug);

	const ownerColumn = allow === 'owner' ? column : undefined;

	const index = `${table}_tenant_id_id_idx`;

	if (index.length > 63) {
		throw new Error('The RLS module name is too long for PostgreSQL identifiers.');
	}

	const collection = pluralize(moduleSlug);

	const files = new Map([
		[
			`models/${moduleName}.ts`,
			`import { defineModel, field } from "@getstrata/framework/model";

export class ${moduleName} extends defineModel({
  table: "${table}",
  fields: { id: field.number(), tenant_id: field.number(), name: field.string() },
  defaultOrderBy: { column: "id", direction: "ASC" },
}) {
  static $fillable = ["name"] as const;
  static $timestamps = false;
}
`,
		],
		[
			`policies/${moduleName}Policy.ts`,
			`${policyImports(true, { allow })}${ownerColumn ? `\nimport type { ${moduleName} } from "../models/${moduleName}.ts";` : ''}

export default class ${moduleName}Policy extends Policy {
${policyActions(true, collection, ownerColumn ? moduleName : undefined, { allow, ownerColumn })}}
`,
		],
		...renderModuleHttp(moduleName, collection, {
			rls: true,
			owner: ownerEntry(fields),
			ownerColumn,
		}),
		['index.ts', renderModuleManifest({ moduleSlug, moduleName, moduleIdentifier, withWeb })],
	]);

	const migration = renderTableMigration({
		name: migrationName,
		table,
		key: 'id',
		keyType: 'serial',
		fields,
		tenantKey: index,
	});

	return {
		files,
		table,
		migration,
		...renderModuleWebScaffold(moduleName, moduleSlug, collection, withWeb, ownerColumn),
		collection,
	};
}

export { renderRlsModuleScaffold, rlsModuleTable };
