import { pluralize } from '@getstrata/core/database/inflection';

type ModuleRenderOptions = {
	moduleSlug: string;
	moduleName: string;
	moduleIdentifier: string;
	withWeb: boolean;
};

/** The abilities a module's routes require, one per action, as list items at `indent`. */
function moduleAbilities(collection: string, indent: string): string {
	return ['list', 'view', 'create', 'update', 'delete']
		.map((action) => `\n${indent}"${collection}:${action}",`)
		.join('');
}

/** Render module sources without consulting or changing the application filesystem. */
function renderModuleFormRequest(
	moduleName: string,
	action: 'Store' | 'Update',
	defaultExport: boolean,
): string {
	const name = `${action}${moduleName}`;

	const store = action === 'Store';

	return `import { FormRequest } from "@getstrata/core/http/formRequest";
import { maxLength, minLength, ${store ? 'required, ' : ''}stringRule } from "@getstrata/core/validation/rules";

export ${defaultExport ? 'default ' : ''}class ${name}Request extends FormRequest.rules({
  name: [${store ? 'required(), ' : ''}stringRule(), minLength(1), maxLength(120)],
}) {}${
		defaultExport
			? `

export type ${name}Data = ReturnType<${name}Request["validatePayload"]>;
`
			: '\n'
	}`;
}

function renderModuleScaffold({
	moduleSlug,
	moduleName,
	moduleIdentifier,
	withWeb,
}: ModuleRenderOptions) {
	const moduleVariable = `${moduleIdentifier}Module`;

	const pluralSlug = pluralize(moduleSlug);

	const tableName = pluralSlug.replaceAll('-', '_');

	const files = new Map<string, string>([
		[
			`models/${moduleName}.ts`,
			`import { defineModel, field, type ModelAttributes } from "@getstrata/core/database/model";

class ${moduleName} extends defineModel({
  table: "${tableName}",
  fields: { id: field.number(), name: field.string() },
  defaultOrderBy: { column: "id", direction: "ASC" },
}) {
  static $fillable = ["name"] as const;
  static $timestamps = false;
}

type ${moduleName}Record = ModelAttributes<${moduleName}>;

export { ${moduleName} };
export type { ${moduleName}Record };
`,
		],
		[
			`policies/${moduleName}Policy.ts`,
			`import type { AuthUser } from "@getstrata/core/auth/authContext";
import { Policy } from "@getstrata/core/auth/policy";
import type { ${moduleName} } from "../models/${moduleName}.ts";

class ${moduleName}Policy extends Policy {
  /** Collection routes: may this user list ${pluralSlug} at all? */
  override viewAny(_user: AuthUser | null): boolean {
    return false;
  }

  override view(_user: AuthUser | null, _resource: ${moduleName}): boolean {
    return false;
  }

  override create(_user: AuthUser | null): boolean {
    return false;
  }

  override update(_user: AuthUser | null, _resource: ${moduleName}): boolean {
    return false;
  }

  override delete(_user: AuthUser | null, _resource: ${moduleName}): boolean {
    return false;
  }
}

export default ${moduleName}Policy;
`,
		],
		[
			`http/requests/Store${moduleName}Request.ts`,
			renderModuleFormRequest(moduleName, 'Store', true),
		],
		[
			`http/requests/Update${moduleName}Request.ts`,
			renderModuleFormRequest(moduleName, 'Update', true),
		],
		[
			'resources.ts',
			`import { defineJsonResource, toPaginatedResourceCollection, toResourceCollection } from "@getstrata/core/http/resources";
import type { PaginationMeta } from "@getstrata/core/pagination";
import type { ${moduleName}Record } from "./models/${moduleName}.ts";

const to${moduleName}Resource = defineJsonResource<${moduleName}Record>()({
  id: { schema: { type: "integer", minimum: 1 }, read: (record) => record.id },
  name: { schema: { type: "string" }, read: (record) => record.name },
});

type ${moduleName}Resource = ReturnType<typeof to${moduleName}Resource>;

function to${moduleName}ResourceCollection(
  records: readonly ${moduleName}Record[],
): ${moduleName}Resource[] {
  return toResourceCollection(records, to${moduleName}Resource);
}

function to${moduleName}PaginatedResourceCollection(
  records: readonly ${moduleName}Record[],
  meta: PaginationMeta,
) {
  return toPaginatedResourceCollection(records, meta, to${moduleName}Resource);
}

export {
  to${moduleName}PaginatedResourceCollection,
  to${moduleName}Resource,
  to${moduleName}ResourceCollection,
};
export type { ${moduleName}Resource };
`,
		],
		[
			`http/controllers/${moduleName}Controller.ts`,
			`import type { BusinessRouteHandler } from "@getstrata/bootstrap/contracts";
import type { CachedJson } from "@getstrata/core/contracts/di";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import { createdResponse, jsonResponse, noContentResponse } from "@getstrata/core/http/response";
import type { RouteRequest } from "@getstrata/core/http/route";
import { buildRequestCacheKey } from "@getstrata/core/http/validation";
import { ${moduleName} } from "../../models/${moduleName}.ts";
import {
  to${moduleName}PaginatedResourceCollection,
  to${moduleName}Resource,
} from "../../resources.ts";
import Store${moduleName}Request from "../requests/Store${moduleName}Request.ts";
import Update${moduleName}Request from "../requests/Update${moduleName}Request.ts";

type ${moduleName}RecordRequest = RouteRequest<{ id: string }>;

const ${moduleIdentifier.toUpperCase()}_CACHE_TAG = "${pluralSlug}";

/** One controller per application. Request state arrives in each action's ports. */
class ${moduleName}Controller {
  constructor(private readonly cachedJson: CachedJson) {}

  readonly index: BusinessRouteHandler = async (request, { database }) => {
    const page = parsePaginationQuery(request);

    return await this.cachedJson(
      buildRequestCacheKey("/${pluralSlug}", request),
      async () => {
        const result = await database.model(${moduleName}).query().paginate(page);

        return to${moduleName}PaginatedResourceCollection(result.data.map((record) => record.toObject()), result.meta);
      },
      [${moduleIdentifier.toUpperCase()}_CACHE_TAG],
      request,
    );
  };

  readonly store: BusinessRouteHandler = async (request, { database }) => {
    const values = await new Store${moduleName}Request().validate(request);

    const record = await database.model(${moduleName}).create(values);

    return createdResponse(to${moduleName}Resource(record.toObject()));
  };

  readonly show = (_request: ${moduleName}RecordRequest, record: ${moduleName}) =>
    jsonResponse(to${moduleName}Resource(record.toObject()));

  readonly update = async (request: ${moduleName}RecordRequest, record: ${moduleName}) => {
    const updated = await record.update(await new Update${moduleName}Request().validate(request));

    return jsonResponse(to${moduleName}Resource(updated.toObject()));
  };

  readonly destroy = async (_request: ${moduleName}RecordRequest, record: ${moduleName}) => {
    await record.delete();

    return noContentResponse();
  };
}

export default ${moduleName}Controller;
`,
		],
		[
			'routes.ts',
			`import type { BusinessRequestPorts } from "@getstrata/bootstrap/contracts";
import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import { definePolicies, recordPolicy, routePolicy } from "@getstrata/core/auth/policy";
import type { AppRouteDeclarations, CachedJson } from "@getstrata/core/contracts/di";
import ${moduleName}Controller from "./http/controllers/${moduleName}Controller.ts";
import Store${moduleName}Request from "./http/requests/Store${moduleName}Request.ts";
import Update${moduleName}Request from "./http/requests/Update${moduleName}Request.ts";
import { to${moduleName}Resource } from "./resources.ts";
import { ${moduleName} } from "./models/${moduleName}.ts";
import ${moduleName}Policy from "./policies/${moduleName}Policy.ts";

const policies = definePolicies({ "${pluralSlug}": new ${moduleName}Policy() });

function create${moduleName}Routes(
  cachedJson: CachedJson,
  kernel: HttpKernel,
  apiPrefix = "",
) {
  const controller = new ${moduleName}Controller(cachedJson);

  const apiBase = apiPrefix + "/${pluralSlug}";

  const find = (id: number, _request: Request, { database }: BusinessRequestPorts) =>
    database.model(${moduleName}).find(id);

  return {
    [apiBase]: {
      GET: kernel.route(controller.index, { auth: "required", ability: "${pluralSlug}:list", policy: routePolicy(policies, "${pluralSlug}", "viewAny"), openApi: { summary: "List ${pluralSlug}", resource: to${moduleName}Resource, pagination: true } }),
      POST: kernel.route(controller.store, { auth: "required", ability: "${pluralSlug}:create", policy: routePolicy(policies, "${pluralSlug}", "create"), openApi: { summary: "Create ${moduleName}", body: Store${moduleName}Request, resource: to${moduleName}Resource, status: 201 } }),
    },
    [apiBase + "/:id"]: {
      GET: kernel.bindModel("id", find, { ...recordPolicy(policies, "${pluralSlug}", "view"), etag: true }, controller.show, { auth: "required", ability: "${pluralSlug}:view", openApi: { summary: "Read ${moduleName}", resource: to${moduleName}Resource } }),
      PATCH: kernel.bindModel("id", find, recordPolicy(policies, "${pluralSlug}", "update"), controller.update, { auth: "required", ability: "${pluralSlug}:update", openApi: { summary: "Update ${moduleName}", body: Update${moduleName}Request, resource: to${moduleName}Resource } }),
      DELETE: kernel.bindModel("id", find, recordPolicy(policies, "${pluralSlug}", "delete"), controller.destroy, { auth: "required", ability: "${pluralSlug}:delete", openApi: { summary: "Delete ${moduleName}", responses: { 204: { description: "Record deleted" } } } }),
    },
  } satisfies AppRouteDeclarations;
}

export { create${moduleName}Routes, policies };
`,
		],
		[
			'index.ts',
			`import { type AppModule } from "@getstrata/bootstrap/contracts";
import ${moduleName}Controller from "./http/controllers/${moduleName}Controller.ts";
import { ${moduleName} } from "./models/${moduleName}.ts";
import { create${moduleName}Routes, policies } from "./routes.ts";${
				withWeb
					? `
import { create${moduleName}WebRoutes } from "./webRoutes.ts";`
					: ''
			}

const ${moduleVariable}: AppModule = {
  name: "${moduleSlug}",
  order: 100,
  tableName: "${tableName}",
  cacheTags: ["${pluralSlug}"],
  models: [${moduleName}],
  // Administrators hold these abilities; ${moduleName}Policy still denies each action until
  // you implement it.
  abilities: {
    admin: [${moduleAbilities(pluralSlug, '      ')}
    ],
  },
  policies,
  routes({ cachedJson, kernel, apiPrefix }) {
    return create${moduleName}Routes(cachedJson, kernel, apiPrefix);
  },${
		withWeb
			? `
  webRoutes({ services, kernel }) {
    return create${moduleName}WebRoutes(services.views, kernel);
  },`
			: ''
	}
};

export default ${moduleVariable};
export { ${moduleName}Controller };
export { default as Store${moduleName}Request } from "./http/requests/Store${moduleName}Request.ts";
export { default as Update${moduleName}Request } from "./http/requests/Update${moduleName}Request.ts";
export {
  to${moduleName}PaginatedResourceCollection,
  to${moduleName}Resource,
  to${moduleName}ResourceCollection,
} from "./resources.ts";
export { create${moduleName}Routes } from "./routes.ts";${
				withWeb
					? `
export { create${moduleName}WebRoutes } from "./webRoutes.ts";`
					: ''
			}
export { ${moduleName} } from "./models/${moduleName}.ts";
export type { ${moduleName}Record } from "./models/${moduleName}.ts";
`,
		],
	]);

	const { webFiles, viewFiles } = renderModuleWebScaffold(moduleName, pluralSlug, withWeb);

	return { files, webFiles, viewFiles, pluralSlug, tableName };
}

function renderModuleWebScaffold(moduleName: string, pluralSlug: string, withWeb: boolean) {
	const webFiles = new Map<string, string>();

	const viewFiles = new Map<string, string>();

	if (withWeb) {
		viewFiles.set(
			'Index.tsx',
			`export default function Index({ data }: { data: Record<string, unknown> }) {
  const records: unknown[] = Array.isArray(data.records) ? data.records : [];

  return (
    <section className="section">
      <h1>${moduleName}s</h1>
      <ul>
        {records.map((record, index) => {
          const name = record !== null && typeof record === "object" && "name" in record
            ? String(record.name ?? "")
            : "";

          return <li key={index}>{name}</li>;
        })}
      </ul>
      {records.length === 0 && <p>No ${pluralSlug} yet.</p>}
    </section>
  );
}
`,
		);

		webFiles.set(
			`http/controllers/${moduleName}WebController.ts`,
			`import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import type { NamespacedViewRenderer } from "@getstrata/core/view";
import { ${moduleName} } from "../../models/${moduleName}.ts";

/** One controller per application. Request state arrives in each action's ports. */
class ${moduleName}WebController {
  constructor(private readonly views: NamespacedViewRenderer) {}

  readonly index: BusinessRouteHandler = async (request, { database }) => {
    const result = await database.model(${moduleName}).query().paginate(parsePaginationQuery(request));

    return this.views.render("index", {
        layout: { title: "${moduleName}s" },
        records: result.data.map(record => record.toObject()),
        meta: result.meta,
      }, { request },
    );
  };
}

export default ${moduleName}WebController;
`,
		);

		webFiles.set(
			'webRoutes.ts',
			`import { routePolicy } from "@getstrata/core/auth/policy";
import type { AppRouteDeclarations } from "@getstrata/core/contracts/di";
import type { ViewRenderer } from "@getstrata/core/view";
import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import ${moduleName}WebController from "./http/controllers/${moduleName}WebController.ts";
import { policies } from "./routes.ts";

function create${moduleName}WebRoutes(views: ViewRenderer, kernel: HttpKernel) {
  const controller = new ${moduleName}WebController(views.namespace("${pluralSlug}"));

  return {
    "/${pluralSlug}": {
      GET: kernel.route(controller.index, { surface: "web", auth: "required", ability: "${pluralSlug}:list", policy: routePolicy(policies, "${pluralSlug}", "viewAny") }),
    },
  } satisfies AppRouteDeclarations;
}

export { create${moduleName}WebRoutes };
`,
		);
	}

	return { webFiles, viewFiles };
}

export { moduleAbilities, renderModuleFormRequest, renderModuleScaffold, renderModuleWebScaffold };
