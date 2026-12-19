import { pluralize } from '@getstrata/core/database/inflection';

import { moduleAbilities, renderModuleFormRequest, renderModuleWebScaffold } from './renderModule';
import { renderTableMigration } from './renderTableMigration';
import { RLS_MODULE_TABLE_PREFIX } from './utils';

interface RlsModuleNames {
	moduleSlug: string;
	moduleName: string;
	moduleIdentifier: string;
	withWeb?: boolean;
}

function renderRlsModuleScaffold(
	{ moduleSlug, moduleName, moduleIdentifier, withWeb = false }: RlsModuleNames,
	migrationName: string,
) {
	const table = `${RLS_MODULE_TABLE_PREFIX}${moduleSlug.replaceAll('-', '_')}`;

	const index = `${table}_tenant_id_id_idx`;

	if (index.length > 63) {
		throw new Error('The RLS module name is too long for PostgreSQL identifiers.');
	}

	const collection = pluralize(moduleSlug);

	const files = new Map([
		[
			`models/${moduleName}.ts`,
			`import { defineModel, field } from "@getstrata/core/database/model";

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
			`import { Policy } from "@getstrata/core/auth/policy";

export class ${moduleName}Policy extends Policy {}
`,
		],
		[
			`http/requests/Store${moduleName}Request.ts`,
			renderModuleFormRequest(moduleName, 'Store', false),
		],
		[
			`http/requests/Update${moduleName}Request.ts`,
			renderModuleFormRequest(moduleName, 'Update', false),
		],
		[
			'resources.ts',
			`import { defineJsonResource } from "@getstrata/core/http/resources";
import type { ${moduleName} } from "./models/${moduleName}.ts";

export const to${moduleName}Resource = defineJsonResource<${moduleName}>()({
  id: { schema: { type: "integer", minimum: 1 }, read: (record) => record.get("id") },
  name: { schema: { type: "string" }, read: (record) => record.get("name") },
});
`,
		],
		[
			'index.ts',
			`import type { AppModule } from "@getstrata/bootstrap/contracts";
import { ${moduleName} } from "./models/${moduleName}.ts";
import { create${moduleName}Routes, policies } from "./routes.ts";${
				withWeb
					? `
import { create${moduleName}WebRoutes } from "./webRoutes.ts";`
					: ''
			}

const ${moduleIdentifier}Module: AppModule = {
  name: "${moduleSlug}",
  order: 100,
  models: [${moduleName}],
  // Workspace administrators and owners hold these abilities; ${moduleName}Policy still denies
  // each action until you implement it.
  abilities: {
    workspace: {
      admin: [${moduleAbilities(collection, '        ')}
      ],
    },
  },
  policies,
  routes({ kernel, apiPrefix }) {
    return create${moduleName}Routes(kernel, apiPrefix);
  },${
		withWeb
			? `
  webRoutes({ services, kernel }) {
    return create${moduleName}WebRoutes(services.views, kernel);
  },`
			: ''
	}
};

export default ${moduleIdentifier}Module;
`,
		],
		[
			`http/controllers/${moduleName}Controller.ts`,
			`import type { BusinessRouteHandler } from "@getstrata/bootstrap/contracts";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import { noContentResponse, privateJsonResponse } from "@getstrata/core/http/response";
import type { RouteRequest } from "@getstrata/core/http/route";
import { ${moduleName} as ModuleModel } from "../../models/${moduleName}.ts";
import { to${moduleName}Resource } from "../../resources.ts";
import { Store${moduleName}Request } from "../requests/Store${moduleName}Request.ts";
import { Update${moduleName}Request } from "../requests/Update${moduleName}Request.ts";

export type RecordRequest = RouteRequest<{ id: string }>;

/** One controller per application. Request state arrives in each action's ports. */
export class ${moduleName}Controller {
  readonly index: BusinessRouteHandler = async (request, { database }) => {
    const { data, meta } = await database.model(ModuleModel).query().paginate(parsePaginationQuery(request));

    return privateJsonResponse({ data: data.map(to${moduleName}Resource), meta });
  };

  readonly store: BusinessRouteHandler = async (request, { database }) => {
    const values = await new Store${moduleName}Request().validate(request);

    const record = await database.model(ModuleModel).create(values);

    return privateJsonResponse(to${moduleName}Resource(record), { status: 201 });
  };

  readonly show = (_request: RecordRequest, record: ModuleModel) => privateJsonResponse(to${moduleName}Resource(record));

  readonly update = async (request: RecordRequest, record: ModuleModel) => {
    await record.update(await new Update${moduleName}Request().validate(request));

    return privateJsonResponse(to${moduleName}Resource(record));
  };

  readonly destroy = async (_request: RecordRequest, record: ModuleModel) => {
    await record.delete();

    return noContentResponse();
  };
}

`,
		],
		[
			'routes.ts',
			`import type { BusinessRequestPorts } from "@getstrata/bootstrap/contracts";
import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import { definePolicies, recordPolicy, routePolicy } from "@getstrata/core/auth/policy";
import type { AppRouteDeclarations } from "@getstrata/core/contracts/di";
import { ${moduleName}Controller } from "./http/controllers/${moduleName}Controller.ts";
import { Store${moduleName}Request } from "./http/requests/Store${moduleName}Request.ts";
import { Update${moduleName}Request } from "./http/requests/Update${moduleName}Request.ts";
import { to${moduleName}Resource } from "./resources.ts";
import { ${moduleName} } from "./models/${moduleName}.ts";
import { ${moduleName}Policy } from "./policies/${moduleName}Policy.ts";

export const policies = definePolicies({ "${collection}": new ${moduleName}Policy() });

export function create${moduleName}Routes(kernel: HttpKernel, apiPrefix = "") {
  const controller = new ${moduleName}Controller();

  const apiBase = apiPrefix + "/${collection}";

  const find = (id: number, _request: Request, { database }: BusinessRequestPorts) =>
    database.model(${moduleName}).find(id);

  // Keep workspace records out of shared caches. Use an If-Match precondition when supplied.
  const recordOptions = { etag: false, requireIfMatch: false };

  return {
    [apiBase]: {
      GET: kernel.route(controller.index, { auth: "required", ability: "${collection}:list", policy: routePolicy(policies, "${collection}", "viewAny"), openApi: { summary: "List ${collection}", resource: to${moduleName}Resource, pagination: true } }),
      POST: kernel.route(controller.store, { auth: "required", ability: "${collection}:create", policy: routePolicy(policies, "${collection}", "create"), openApi: { summary: "Create ${moduleName}", body: Store${moduleName}Request, resource: to${moduleName}Resource, status: 201 } }),
    },
    [apiBase + "/:id"]: {
      GET: kernel.bindModel("id", find, { ...recordPolicy(policies, "${collection}", "view"), ...recordOptions }, controller.show, { auth: "required", ability: "${collection}:view", openApi: { summary: "Read ${moduleName}", resource: to${moduleName}Resource } }),
      PATCH: kernel.bindModel("id", find, { ...recordPolicy(policies, "${collection}", "update"), ...recordOptions }, controller.update, { auth: "required", ability: "${collection}:update", openApi: { summary: "Update ${moduleName}", body: Update${moduleName}Request, resource: to${moduleName}Resource } }),
      DELETE: kernel.bindModel("id", find, { ...recordPolicy(policies, "${collection}", "delete"), ...recordOptions }, controller.destroy, { auth: "required", ability: "${collection}:delete", openApi: { summary: "Delete ${moduleName}", responses: { 204: { description: "Record deleted" } } } }),
    },
  } satisfies AppRouteDeclarations;
}
`,
		],
	]);

	const migration = renderTableMigration({
		name: migrationName,
		table,
		key: 'id',
		keyType: 'serial',
		nameColumn: true,
		tenantKey: index,
	});

	return {
		files,
		migration,
		...renderModuleWebScaffold(moduleName, collection, withWeb),
		collection,
	};
}

export { renderRlsModuleScaffold };
