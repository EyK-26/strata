/** Rewrite the files of a module that describe its one `name` column to describe `--fields`. */
import { join } from 'node:path';

import type { FieldSpec } from './fields.ts';
import { isRequestField, modelEntry, presenterFields, renderRequest } from './renderFields.ts';
import { renderModel } from './renderModel.ts';

interface ModuleFields {
	readonly moduleName: string;
	/** The module directory's path segments, relative to the application. */
	readonly directory: readonly string[];
	readonly table: string;
	readonly fields: readonly FieldSpec[];
	readonly rls: boolean;
}

const NAME_ENTRY =
	/^ {2}name: \{ schema: \{ type: "string" \}, read: \(record\) => record\.get\("name"\) \},$/m;

function applyModuleFields(
	files: Map<string, string>,
	viewFiles: Map<string, string>,
	{ moduleName, directory, table, fields, rls }: ModuleFields,
): void {
	const requested = fields.filter(isRequestField);

	files.set(
		`models/${moduleName}.ts`,
		renderModel({
			className: moduleName,
			segments: [...directory, 'models', `${moduleName}.ts`],
			table,
			key: 'id',
			entries: [
				{ name: 'id', type: 'number', nullable: false },
				...(rls ? [{ name: 'tenant_id', type: 'number' as const, nullable: false }] : []),
				...fields.map(modelEntry),
			],
			fields,
			fillable: requested.map((spec) => spec.name),
			timestamps: false,
			ordered: true,
		}),
	);

	for (const action of ['Store', 'Update']) {
		files.set(
			join('http', 'requests', `${action}${moduleName}Request.ts`),
			renderRequest(`${action}${moduleName}Request`, fields, {
				partial: action === 'Update',
				named: true,
				tenant: rls,
			}),
		);
	}

	// A cached response would keep what the columns hold encrypted.
	if (fields.some((spec) => spec.type === 'encrypted')) {
		files.set(
			'routes.ts',
			(files.get('routes.ts') ?? '').replace(
				/\n {6}index: \{ cache: \{ tags: \[[^\]]*\] \} \},/,
				'',
			),
		);
	}

	const presented = presenterFields(fields);

	const resources = (files.get('resources.ts') ?? '').replace(NAME_ENTRY, () => presented.entries);

	files.set(
		'resources.ts',
		presented.dates
			? resources.replace('defineJsonResource', 'defineJsonResource, serializeDate')
			: resources,
	);

	const view = viewFiles.get('index.tsx');

	if (view !== undefined && !fields.some((spec) => spec.name === 'name')) {
		const label = requested[0]?.name ?? 'id';

		viewFiles.set('index.tsx', view.replace('record.name', `record.${label}`));
	}
}

export { applyModuleFields };
