import { pluralize } from '@getstrata/core/database/inflection';

import { type FieldSpec, NAME_FIELD } from './fields.ts';
import {
	moduleAbilities,
	moduleModelImport,
	renderModuleFormRequest,
	renderModuleWebScaffold,
} from './renderModule';
import { renderTableMigration } from './renderTableMigration';
import { RLS_MODULE_TABLE_PREFIX } from './utils';

interface RlsModuleNames {
	moduleSlug: string;
	moduleName: string;
	moduleIdentifier: string;
	withWeb?: boolean;
}

const rlsModuleTable = (moduleSlug: string) =>
	`${RLS_MODULE_TABLE_PREFIX}${moduleSlug.replaceAll('-', '_')}`;

function renderRlsModuleScaffold(
	{ moduleSlug, moduleName, moduleIdentifier, withWeb = false }: RlsModuleNames,
	migrationName: string,
	fields: readonly FieldSpec[] = [NAME_FIELD],
) {
	const table = rlsModuleTable(moduleSlug);

	const index = `${table}_tenant_id_id_idx`;

	if (index.length > 63) {
		throw new Error('The RLS module name is too long for PostgreSQL identifiers.');
	}

	const collection = pluralize(moduleSlug);

	const registeredModel = moduleModelImport(moduleName, ['AppModule']);

	const routeModel = moduleModelImport(moduleName, ['HttpKernel']);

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
import { ${registeredModel.imported} } from "./models/${moduleName}.ts";
import { create${moduleName}Routes, policies } from "./routes.ts";${
				withWeb
					? `
import { create${moduleName}WebRoutes } from "./webRoutes.ts";`
					: ''
			}

const ${moduleIdentifier}Module: AppModule = {
  name: "${moduleSlug}",
  order: 100,
  models: [${registeredModel.local}],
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

export class ${moduleName}Controller {
  readonly index: BusinessRouteHandler = async (request) => {
    const { data, meta } = await ModuleModel.query().paginate(parsePaginationQuery(request));

    return privateJsonResponse({ data: data.map(to${moduleName}Resource), meta });
  };

  readonly store: BusinessRouteHandler = async (request) => {
    const values = await new Store${moduleName}Request().validate(request);

    const record = await ModuleModel.create(values);

    return privateJsonResponse(to${moduleName}Resource(record), { status: 201 });
  };

  readonly show = (_request: RouteRequest<{ id: string }>, record: ModuleModel) => privateJsonResponse(to${moduleName}Resource(record));

  readonly update = async (request: RouteRequest<{ id: string }>, record: ModuleModel) => {
    await record.update(await new Update${moduleName}Request().validate(request));

    return privateJsonResponse(to${moduleName}Resource(record));
  };

  readonly destroy = async (_request: RouteRequest<{ id: string }>, record: ModuleModel) => {
    await record.delete();

    return noContentResponse();
  };
}

`,
		],
		[
			'routes.ts',
			`import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import { definePolicies } from "@getstrata/core/auth/policy";
import { ${moduleName}Controller } from "./http/controllers/${moduleName}Controller.ts";
import { Store${moduleName}Request } from "./http/requests/Store${moduleName}Request.ts";
import { Update${moduleName}Request } from "./http/requests/Update${moduleName}Request.ts";
import { to${moduleName}Resource } from "./resources.ts";
import { ${routeModel.imported} } from "./models/${moduleName}.ts";
import { ${moduleName}Policy } from "./policies/${moduleName}Policy.ts";

export const policies = definePolicies({ "${collection}": new ${moduleName}Policy() });

export function create${moduleName}Routes(kernel: HttpKernel, apiPrefix = "") {
  const controller = new ${moduleName}Controller();

  return kernel.resource(apiPrefix + "/${collection}", {
    model: ${routeModel.local},
    policy: "${collection}",
    controller,
    actions: {
      index: { ability: "${collection}:list", openApi: { summary: "List ${collection}", resource: to${moduleName}Resource, pagination: true } },
      store: { ability: "${collection}:create", openApi: { summary: "Create ${moduleName}", body: Store${moduleName}Request, resource: to${moduleName}Resource, status: 201 } },
      show: { ability: "${collection}:view", etag: true, openApi: { summary: "Read ${moduleName}", resource: to${moduleName}Resource } },
      update: { ability: "${collection}:update", requireIfMatch: false, openApi: { summary: "Update ${moduleName}", body: Update${moduleName}Request, resource: to${moduleName}Resource } },
      destroy: { ability: "${collection}:delete", requireIfMatch: false, openApi: { summary: "Delete ${moduleName}", responses: { 204: { description: "Record deleted" } } } },
    },
  });
}
`,
		],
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
		...renderModuleWebScaffold(moduleName, collection, withWeb),
		collection,
	};
}

export { renderRlsModuleScaffold, rlsModuleTable };
