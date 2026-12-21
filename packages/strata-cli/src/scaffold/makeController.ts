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

	return `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";

// Implement each action with your domain service and authorize it when registering the route.
export class ${className} {
${actions.map((action) => `  readonly ${action}: BusinessRouteHandler = () => new Response(null, { status: 501 });`).join('\n')}
}
`;
}

// Standalone controllers receive an already bound model. Their caller chooses
// the parameter name (for example :sku), unlike the fixed :id of kernel.resource.
function renderModelController(className: string, segments: string[], model: ResourceModel) {
	const local = model.name;

	const request = `Save${className.slice(0, -'Controller'.length)}Request`;

	const record = [className, 'BusinessRouteHandler', 'FormRequest', 'Request', request].includes(
		local,
	)
		? `Resource${local}`
		: local;

	const { field } = model;

	const present = `${model.name}Resource`;

	const modelImport = relative(dirname(join(...segments)), join(...model.segments))
		.split(sep)
		.join('/');

	const imported =
		model.exportedName === 'default'
			? record
			: `{ ${local}${record === local ? '' : ` as ${record}`} }`;

	const create = `${record}.create(values${model.stringKey ? `, { ${propertyName(model.key)}: crypto.randomUUID() }` : ''})`;

	const json = model.rls ? 'privateJsonResponse' : 'jsonResponse';

	const responseImports = model.rls
		? 'noContentResponse, privateJsonResponse'
		: 'createdResponse, jsonResponse, noContentResponse';

	const created = model.rls
		? `privateJsonResponse(${present}(record), { status: 201 })`
		: `createdResponse(${present}(record))`;

	return `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { FormRequest } from "@getstrata/core/http/formRequest";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import { ${responseImports} } from "@getstrata/core/http/response";
import { maxLength, minLength, required, stringRule } from "@getstrata/core/validation/rules";
import ${imported} from ${JSON.stringify(modelImport)};

export class ${request} extends FormRequest.rules({
  ${propertyName(field)}: [required(), stringRule(), minLength(1), maxLength(120)],
}) {}

export function ${present}(record: ${record}) {
  return { ${propertyName(model.key)}: record.id, ${propertyName(field)}: record.get(${JSON.stringify(field)}) };
}

export class ${className} {
  readonly index: BusinessRouteHandler = async (request) => {
    const page = parsePaginationQuery(request);

    const result = await ${record}.query().paginate(page);

    return ${json}({ data: result.data.map(${present}), meta: result.meta });
  };

  readonly store: BusinessRouteHandler = async (request) => {
    const values = await new ${request}().validate(request);

    const record = await ${create};

    return ${created};
  };

  readonly show = (_request: Request, record: ${record}) => ${json}(${present}(record));

  readonly update = async (request: Request, record: ${record}) => {
    const values = await new ${request}().validate(request);

    return ${json}(${present}(await record.update(values)));
  };

  readonly destroy = async (_request: Request, record: ${record}) => {
    await record.delete();

    return noContentResponse();
  };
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
		: `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { jsonResponse } from "@getstrata/core/http/response";

class ${className} {
  readonly index: BusinessRouteHandler = () => jsonResponse({ message: "${className}" });
}

export { ${className} };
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
	const help = args.includes('--help') || args.includes('-h');

	const options = new Map<string, string>();

	const positionals: string[] = [];

	for (let index = 0; !help && index < args.length; index++) {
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

	const parsed = scaffoldArguments('make:controller', help ? args : positionals, [
		'--resource [--model <Name|Group/Name> [--field <column>] [--key-type <number|string>]]',
	]);

	if (!parsed) {
		return;
	}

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
	console.log(
		model
			? `Allow ${field} in the model's mass-assignment rules. Register collection policies and bind authorized records for show, update and destroy.`
			: resource
				? 'Implement the resource actions with your domain service before registering them with authorization. Use --resource --model for working model-backed actions.'
				: 'Register its methods in src/routes/web.ts or src/routes/api.ts.',
	);
	console.log('Construct it once in the route file and inject any application services it uses.');
}

export { controllerScaffold, makeControllerCommand };
