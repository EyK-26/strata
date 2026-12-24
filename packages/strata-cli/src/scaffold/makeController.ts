import { lstatSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isModelClass, modelFieldKind, modelTable } from '@getstrata/core/database/model';

import {
	appRelativePath,
	scaffoldArguments,
	scaffoldNameParts,
	writeScaffoldFile,
} from './scaffoldFile';
import { scaffoldChoices, toPascalCase } from './utils';

interface ResourceModel {
	readonly segments: string[];
	readonly name: string;
	readonly exportedName?: string;
	readonly key: string;
	readonly stringKey: boolean;
	readonly field: string;
	readonly rls: boolean;
}

function propertyName(name: string): string {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name !== '__proto__'
		? name
		: `[${JSON.stringify(name)}]`;
}

function renderResourceSkeleton(className: string) {
	const actions = ['index', 'store', 'show', 'update', 'destroy'];

	return `// Implement each action with your domain service.
export class ${className} {
${actions.map((action) => `  ${action}() {\n    return new Response(null, { status: 501 });\n  }`).join('\n\n')}
}
`;
}

/** A controller for `resource(...)`: the route binds, authorizes and serializes the record. */
function renderModelController(className: string, segments: string[], model: ResourceModel) {
	const local = model.name;

	const request = `Save${className.slice(0, -'Controller'.length)}Request`;

	const record = [className, 'Context', 'FormRequest', request].includes(local)
		? `Resource${local}`
		: local;

	const { field } = model;

	const present = `to${local}Resource`;

	const modelImport = relative(dirname(join(...segments)), join(...model.segments))
		.split(sep)
		.join('/');

	const imported =
		model.exportedName === 'default'
			? record
			: `{ ${local}${record === local ? '' : ` as ${record}`} }`;

	const create = `${record}.create(input${model.stringKey ? `, { ${propertyName(model.key)}: crypto.randomUUID() }` : ''})`;

	const keyType = model.stringKey ? 'string' : 'integer';

	return `import type { Context } from "@getstrata/bootstrap/routes";
import { FormRequest } from "@getstrata/core/http/formRequest";
import { defineJsonResource } from "@getstrata/core/http/resources";
import { maxLength, minLength, required, stringRule } from "@getstrata/core/validation/rules";
import ${imported} from ${JSON.stringify(modelImport)};

export class ${request} extends FormRequest.rules({
  ${propertyName(field)}: [required(), stringRule(), minLength(1), maxLength(255)],
}) {}

export const ${present} = defineJsonResource<${record}>()({
  ${propertyName(model.key)}: { schema: { type: "${keyType}" }, read: (record) => record.id },
  ${propertyName(field)}: { schema: { type: "string" }, read: (record) => record.get(${JSON.stringify(field)}) },
});

export class ${className} {
  index({ page }: Context) {
    return ${record}.query().paginate(page);
  }

  store({ input }: Context<{ input: typeof ${request} }>) {
    return ${create};
  }

  show({ record }: Context<{ record: ${record} }>) {
    return record;
  }

  update({ record, input }: Context<{ record: ${record}; input: typeof ${request} }>) {
    return record.update(input);
  }

  async destroy({ record }: Context<{ record: ${record} }>) {
    await record.delete();
  }
}
`;
}

function controllerScaffold(input: string, resource: boolean, model?: ResourceModel) {
	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Controller') ? name : `${name}Controller`;

	const segments = ['src', 'http', 'controllers', ...parts.slice(0, -1), `${className}.ts`];

	const content = resource
		? model
			? renderModelController(className, segments, model)
			: renderResourceSkeleton(className)
		: `export class ${className} {
  index() {
    return { message: "${className}" };
  }
}
`;

	return {
		segments,
		content,
		label: 'Controller',
	};
}

/** Load only the requested conventional model file. Output creation has its own exclusive checks. */
async function loadResourceModel(
	modelName: string,
	field: string,
	keyType?: string,
): Promise<ResourceModel> {
	const parts = scaffoldNameParts(modelName, 'make:controller --model').map(toPascalCase);

	const leaf = parts.at(-1) ?? '';

	const segments = ['src', 'models', ...parts.slice(0, -1), `${leaf}.ts`];

	let path = process.cwd();

	for (const [index, segment] of segments.entries()) {
		path = join(path, segment);
		const entry = lstatSync(path, { throwIfNoEntry: false });

		if (!entry) {
			throw new Error(
				`Model ${modelName} was not found at ${segments.join('/')}. Generate it with make:model or use its relative name under src/models.`,
			);
		}

		if (index === segments.length - 1 ? !entry.isFile() : !entry.isDirectory()) {
			throw new Error(
				`--model requires a regular model file under src/models. Check ${appRelativePath(path)}.`,
			);
		}
	}

	const exports: Record<string, unknown> = await import(pathToFileURL(path).href);

	for (const exportedName of new Set([parts.join(''), leaf, 'default'])) {
		const model = exports[exportedName];

		if (!isModelClass(model)) {
			continue;
		}

		const key = modelTable(model).primaryKey;

		if (key === field) {
			throw new Error('--field must be distinct from the primary key.');
		}

		if (modelFieldKind(model, field) !== 'string') {
			throw new Error(
				`Model ${modelName} has no declared text field "${field}"; choose a text field with --field.`,
			);
		}

		const hidden = Reflect.get(model, '$hidden');

		const visible = Reflect.get(model, '$visible');

		if (
			[key, field].some(
				(column) =>
					(Array.isArray(hidden) && hidden.includes(column)) ||
					(Array.isArray(visible) && visible.length > 0 && !visible.includes(column)),
			)
		) {
			throw new Error('Resource controllers require public model fields for the key and --field.');
		}

		const rls = (await scaffoldChoices())?.tenancy === 'rls';

		if (rls && field === 'tenant_id') {
			throw new Error('Workspace ownership cannot be edited by an RLS resource controller.');
		}

		const declaredType = modelFieldKind(model, key);

		if (keyType && declaredType && keyType !== declaredType) {
			throw new Error(`--key-type must match the model's declared ${declaredType} primary key.`);
		}

		if (!declaredType && !keyType) {
			throw new Error(`Specify --key-type for the model's "${key}" primary key.`);
		}

		return {
			segments,
			name: exportedName === 'default' ? leaf : exportedName,
			exportedName,
			field,
			key,
			stringKey: (declaredType ?? keyType) === 'string',
			rls,
		};
	}

	throw new Error(
		`Model ${modelName} must export an authored model class as ${parts.join('')}, ${leaf}, or default.`,
	);
}

async function makeControllerCommand(...args: string[]): Promise<void> {
	const options = new Map<string, string>();

	const positionals: string[] = [];

	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? '';

		const [flag = arg] = arg.split('=', 1);

		if (arg !== '--resource' && !['--model', '--field', '--key-type'].includes(flag)) {
			positionals.push(arg);
			continue;
		}

		if (options.has(flag)) {
			throw new Error(`Specify ${flag} only once.`);
		}

		if (flag === '--resource') {
			options.set(flag, '');
			continue;
		}

		const value = arg === flag ? args[++index] : arg.slice(flag.length + 1);

		if (!value || value.startsWith('-')) {
			throw new Error(
				flag === '--model' ? '--model requires a model name.' : `${flag} requires a value.`,
			);
		}

		options.set(flag, value);
	}

	const parsed = scaffoldArguments('make:controller', positionals);

	const [input] = parsed;

	const resource = options.has('--resource');

	const modelName = options.get('--model');

	const field = options.get('--field') ?? 'name';

	const keyType = options.get('--key-type');

	if (modelName && !resource) {
		throw new Error('--model requires --resource.');
	}

	if (!modelName && (options.has('--field') || keyType)) {
		throw new Error('--field or --key-type requires --model.');
	}

	if (keyType !== undefined && keyType !== 'number' && keyType !== 'string') {
		throw new Error('--key-type must be number or string.');
	}

	const model = modelName ? await loadResourceModel(modelName, field, keyType) : undefined;

	const { segments, content, label } = controllerScaffold(input, resource, model);

	const path = await writeScaffoldFile(segments, content, label);

	console.log(`Created controller: ${appRelativePath(path)}`);
	const [first = ''] = input.split('/');

	const declare = model
		? `Declare resource("/...", ${segments.at(-1)?.slice(0, -3)}, { model: ${model.name}, input: { store, update }, output }) in src/routes/api.ts, with a policy named after the path${model.key === 'id' ? '' : ` and key: "${model.key}"`}. Allow ${field} in the model's mass-assignment rules.`
		: `Declare its routes in src/routes/web.ts or src/routes/api.ts, such as get("/${first.toLowerCase()}", [${segments.at(-1)?.slice(0, -3)}, "index"]).`;

	console.log(
		resource && !model
			? 'Implement the resource actions with your domain service, or use --resource --model for working model-backed actions.'
			: declare,
	);
}

export { controllerScaffold, makeControllerCommand };
