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

function renderResourceController(className: string, segments: string[], model?: ResourceModel) {
	const local = model?.name ?? 'Item';

	const request = model ? `Save${className.slice(0, -'Controller'.length)}Request` : 'SaveRequest';

	const record = [className, 'BusinessRouteHandler', 'FormRequest', 'Request', request].includes(
		local,
	)
		? `Resource${local}`
		: local;

	const field = model?.field ?? 'name';

	const present = model ? `${model.name}Resource` : 'this.present';

	const modelImport =
		model &&
		relative(dirname(join(...segments)), join(...model.segments))
			.split(sep)
			.join('/');

	const imported =
		model?.exportedName === 'default'
			? record
			: `{ ${local}${record === local ? '' : ` as ${record}`} }`;

	const source = model
		? `import ${imported} from ${JSON.stringify(modelImport)};`
		: `import type { BusinessRequestPorts } from "@getstrata/bootstrap/persistenceContracts";

type Database = BusinessRequestPorts["database"];

interface Editable {
  update(input: { name: string }): Promise<this>;
  delete(): Promise<unknown>;
}

interface Collection<Item> {
  list(database: Database, page: ReturnType<typeof parsePaginationQuery>): Promise<{ data: Item[]; meta: object }>;
  create(database: Database, input: { name: string }): Promise<Item>;
  present(item: Item): object;
}`;

	const resource = model
		? `
export function ${present}(record: ${record}) {
  return { ${propertyName(model.key)}: record.id, ${propertyName(field)}: record.get(${JSON.stringify(field)}) };
}
`
		: '';

	const adapter = model
		? ''
		: `
  constructor(private readonly collection: Collection<Item>) {}

  private readonly present = (record: Item) => this.collection.present(record);
`;

	const parameters = model ? 'request' : 'request, { database }';

	const list = model
		? `${record}.query().paginate(page)`
		: 'this.collection.list(database, page)';

	const create = model
		? `${record}.create(values${model.stringKey ? `, { ${propertyName(model.key)}: crypto.randomUUID() }` : ''})`
		: 'this.collection.create(database, values)';

	const json = model?.rls ? 'privateJsonResponse' : 'jsonResponse';

	const responseImports = model?.rls
		? 'noContentResponse, privateJsonResponse'
		: 'createdResponse, jsonResponse, noContentResponse';

	const created = model?.rls
		? `privateJsonResponse(${present}(record), { status: 201 })`
		: `createdResponse(${present}(record))`;

	return `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { FormRequest } from "@getstrata/core/http/formRequest";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import { ${responseImports} } from "@getstrata/core/http/response";
import { maxLength, minLength, required, stringRule } from "@getstrata/core/validation/rules";
${source}

${model ? 'export ' : ''}class ${request} extends FormRequest.rules({
  ${propertyName(field)}: [required(), stringRule(), minLength(1), maxLength(120)],
}) {}
${resource}
// Register collection policies on index/store and bind authorized records for the other actions.
class ${className}${model ? '' : '<Item extends Editable>'} {${adapter}
  readonly index: BusinessRouteHandler = async (${parameters}) => {
    const page = parsePaginationQuery(request);

    const result = await ${list};

    return ${json}({ data: result.data.map(${present}), meta: result.meta });
  };

  readonly store: BusinessRouteHandler = async (${parameters}) => {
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

export { ${className} };
`;
}

function controllerScaffold(input: string, resource: boolean, model?: ResourceModel) {
	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const className = name.endsWith('Controller') ? name : `${name}Controller`;

	const segments = ['src', 'http', 'controllers', ...parts.slice(0, -1), `${className}.ts`];

	const content = resource
		? renderResourceController(className, segments, model)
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
			rls: (await scaffoldChoices())?.tenancy === 'rls',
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
				? 'Inject list, create and present operations. Bind authorized records for show, update and destroy.'
				: 'Register its methods in src/routes/web.ts or src/routes/api.ts.',
	);
	console.log(
		'Construct it once in the route file with its stable services; each action receives the request and its ports.',
	);
}

export { controllerScaffold, makeControllerCommand };
