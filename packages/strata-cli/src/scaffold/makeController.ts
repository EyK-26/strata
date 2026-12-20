import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile';
import { toPascalCase } from './utils';

interface ResourceModel {
	readonly parts: string[];
	readonly key: string;
	readonly stringKey: boolean;
}

function renderResourceController(className: string, model?: ResourceModel) {
	const record = model ? 'ResourceRecord' : 'Item';

	const source = model
		? `import { ${model.parts.join('')} as ResourceRecord } from "${'../'.repeat(model.parts.length + 1)}models/${model.parts.join('/')}.ts";`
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

	const presentation = model
		? `  private readonly present = (record: ResourceRecord) => {
    const row = record.toObject();

    return { ${model.key}: row.${model.key}, name: row.name };
  };`
		: `  constructor(private readonly collection: Collection<Item>) {}

  private readonly present = (record: Item) => this.collection.present(record);`;

	const list = model
		? 'database.model(ResourceRecord).query().paginate(page)'
		: 'this.collection.list(database, page)';

	const store = model
		? `database.model(ResourceRecord).create(${model.stringKey ? `{ ${model.key}: crypto.randomUUID(), name }` : '{ name }'})`
		: 'this.collection.create(database, { name })';

	return `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { FormRequest } from "@getstrata/core/http/formRequest";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import { createdResponse, jsonResponse, noContentResponse } from "@getstrata/core/http/response";
import { maxLength, minLength, required, stringRule } from "@getstrata/core/validation/rules";
${source}

class NameRequest extends FormRequest.rules({
  name: [required(), stringRule(), minLength(1), maxLength(120)],
}) {}

// Register collection policies on index/store and bind authorized records for the other actions.
class ${className}${model ? '' : '<Item extends Editable>'} {
${presentation}

  readonly index: BusinessRouteHandler = async (request, { database }) => {
    const page = parsePaginationQuery(request);

    const result = await ${list};

    return jsonResponse({ data: result.data.map(this.present), meta: result.meta });
  };

  readonly store: BusinessRouteHandler = async (request, { database }) => {
    const { name } = await new NameRequest().validate(request);

    const record = await ${store};

    return createdResponse(this.present(record));
  };

  readonly show = (_request: Request, record: ${record}) => jsonResponse(this.present(record));

  readonly update = async (request: Request, record: ${record}) => {
    const { name } = await new NameRequest().validate(request);

    return jsonResponse(this.present(await record.update({ name })));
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

	const content = resource
		? renderResourceController(className, model)
		: `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { jsonResponse } from "@getstrata/core/http/response";

class ${className} {
  readonly index: BusinessRouteHandler = () => jsonResponse({ message: "${className}" });
}

export { ${className} };
`;

	return {
		segments: ['src', 'http', 'controllers', ...parts.slice(0, -1), `${className}.ts`],
		content,
		label: 'Controller',
	};
}

async function makeControllerCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:controller', args, ['--resource']);

	if (!parsed) {
		return;
	}

	const [input] = parsed;

	if (args.length > 2) {
		throw new Error('Specify --resource only once.');
	}

	const resource = args.includes('--resource');

	const { segments, content, label } = controllerScaffold(input, resource);

	const path = await writeScaffoldFile(segments, content, label);

	console.log(`Created controller: ${appRelativePath(path)}`);
	console.log(
		resource
			? 'Inject list, create and present operations. Bind authorized records for show, update and destroy.'
			: 'Register its methods in src/routes/web.ts or src/routes/api.ts.',
	);
	console.log(
		'Construct it once in the route file with its stable services; each action receives the request and its ports.',
	);
}

export { controllerScaffold, makeControllerCommand };
