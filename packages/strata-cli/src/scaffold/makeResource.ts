import { dirname, join, relative, sep } from 'node:path';

import { templateMaker } from './makeApplication';
import { assertModelName, defaultModelTable, migrationScaffold, modelScaffold } from './makeModel';
import { policyScaffold } from './makePolicy';
import { requestScaffold } from './makeRequest';
import { scaffoldArguments, writeScaffoldFiles } from './scaffoldFile';
import { assertUnreservedTableName, scaffoldChoices, toKebabCase, toPascalCase } from './utils';

const command = 'make:resource';

const crud = '--crud';

function importPath(from: string[], to: string[]): string {
	const path = relative(dirname(join(...from)), join(...to))
		.split(sep)
		.join('/');

	return JSON.stringify(path.startsWith('../') ? path : `./${path}`);
}

async function makeResourceCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments(command, args, [crud]);

	if (!parsed) {
		return;
	}

	const [input] = parsed;

	if (!args.includes(crud)) {
		return (await templateMaker(command)())(...args);
	}

	if (args.length > 2) {
		throw new Error('Specify --crud only once.');
	}

	const parts = input.split('/');

	assertModelName(parts, `${command} ${crud}`);

	const table = defaultModelTable(parts);

	assertUnreservedTableName(table, `${command} ${crud}`);

	const tenancy = (await scaffoldChoices())?.tenancy;

	const rls = tenancy === 'rls';

	const classParts = parts.map(toPascalCase);

	const groups = classParts.slice(0, -1);

	const leaf = classParts.at(-1);

	const model = modelScaffold(classParts, table, 'id', 'number', {
		migration: true,
		resource: true,
		rls,
	});

	const migration = migrationScaffold(table, 'id', 'number', tenancy, `${command} ${crud}`);

	const requestName = `Save${leaf}Request`;

	const controllerName = `${leaf}Controller`;

	const presenterName = `to${leaf}Resource`;

	const policyName = `${leaf}Policy`;

	const routeName = `create${model.name}Routes`;

	const route = toKebabCase(table);

	const requestFile = requestScaffold(groups, requestName);

	const policy = policyScaffold(groups, policyName);

	const controller = ['src', 'http', 'controllers', ...groups, `${controllerName}.ts`];

	const presenter = ['src', 'http', 'resources', ...groups, `${leaf}Resource.ts`];

	const routes = ['src', 'routes', ...groups, `${route}.ts`];

	const json = rls ? 'privateJsonResponse' : 'jsonResponse';

	const created = rls
		? `privateJsonResponse(${presenterName}(record), { status: 201 })`
		: `createdResponse(${presenterName}(record))`;

	const files = [
		model,
		migration,
		requestFile,
		policy,
		{
			label: 'Presenter',
			segments: presenter,
			content: `import { defineJsonResource } from "@getstrata/core/http/resources";
import type { ${model.name} as ResourceModel } from ${importPath(presenter, model.segments)};

export const ${presenterName} = defineJsonResource<ResourceModel>()({
  id: { schema: { type: "integer" }, read: (record) => record.id },
  name: { schema: { type: "string" }, read: (record) => record.get("name") },
});
`,
		},
		{
			label: 'Controller',
			segments: controller,
			content: `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { paginateResource } from "@getstrata/core/http/resources";
import { ${rls ? 'noContentResponse, privateJsonResponse' : 'createdResponse, jsonResponse, noContentResponse'} } from "@getstrata/core/http/response";
import type { RouteRequest } from "@getstrata/core/http/route";
import { ${model.name} as ResourceModel } from ${importPath(controller, model.segments)};
import ${requestName} from ${importPath(controller, requestFile.segments)};
import { ${presenterName} } from ${importPath(controller, presenter)};

export class ${controllerName} {
  readonly index: BusinessRouteHandler = (request) =>
    paginateResource(request, ResourceModel.query().orderBy({ id: "asc" }), ${presenterName}${rls ? ', { headers: { "Cache-Control": "private, no-store" } }' : ''});

  readonly store: BusinessRouteHandler = async (request) => {
    const values = await new ${requestName}().validate(request);

    const record = await ResourceModel.create(values);

    return ${created};
  };

  readonly show = (_request: RouteRequest<{ id: string }>, record: ResourceModel) => ${json}(${presenterName}(record));

  readonly update = async (request: RouteRequest<{ id: string }>, record: ResourceModel) => {
    const values = await new ${requestName}().validate(request);

    return ${json}(${presenterName}(await record.update(values)));
  };

  readonly destroy = async (_request: RouteRequest<{ id: string }>, record: ResourceModel) => {
    await record.delete();

    return noContentResponse();
  };
}
`,
		},
		{
			label: 'Routes',
			segments: routes,
			content: `import type { ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import { ${controllerName} } from ${importPath(routes, controller)};
import ${requestName} from ${importPath(routes, requestFile.segments)};
import { ${presenterName} } from ${importPath(routes, presenter)};
import { ${model.name} as ResourceModel } from ${importPath(routes, model.segments)};

export function ${routeName}({ apiPrefix = "", kernel }: ModuleRouteContext) {
  const controller = new ${controllerName}();

  return kernel.resource(apiPrefix + "/${route}", {
    model: ResourceModel,
    policy: "${route}",
    controller,
    actions: {
      index: { openApi: { pagination: true, resource: ${presenterName} } },
      store: { openApi: { body: ${requestName}, resource: ${presenterName}, status: 201 } },
      show: { etag: true, openApi: { resource: ${presenterName} } },
      update: { openApi: { body: ${requestName}, resource: ${presenterName} } },
      destroy: { openApi: { responses: { 204: { description: "Record deleted" } } } },
    },
  });
}
`,
		},
	];

	await writeScaffoldFiles(files, migration.validate);

	for (const file of files) {
		console.log(`Created ${file.label.toLowerCase()}: ${file.segments.join('/')}`);
	}

	console.log(`Add ${model.name} to modelDefinitions in src/models/register.ts.`);
	console.log(
		`Add "${route}": new ${policyName}() to definePolicies in src/policies/register.ts. The policy denies every action until you implement it.`,
	);
	console.log(
		`Import ${routeName} from ${importPath(['src', 'routes', 'api.ts'], routes)} in src/routes/api.ts. Pass { name: "${route}", routes: ${routeName}(context) } to composeRouteMaps.`,
	);
	console.log('Review the generated schema before bun strata migrate.');
}

export { makeResourceCommand };
