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
import type { ${moduleName} } from "../models/${moduleName}";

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
			`import { FormRequest } from "@getstrata/core/http/formRequest";
import { maxLength, minLength, required, stringRule, validateObject } from "@getstrata/core/validation/rules";

interface Store${moduleName}Data {
  name: string;
}

class Store${moduleName}Request extends FormRequest<Store${moduleName}Data> {
  protected parse(payload: unknown): Store${moduleName}Data {
    const data = validateObject(payload, {
      name: [required(), stringRule(), minLength(1), maxLength(120)],
    });

    return { name: data.name };
  }
}

export default Store${moduleName}Request;
export type { Store${moduleName}Data };
`,
		],
		[
			`http/requests/Update${moduleName}Request.ts`,
			`import { FormRequest } from "@getstrata/core/http/formRequest";
import { maxLength, minLength, stringRule, validateObject } from "@getstrata/core/validation/rules";

interface Update${moduleName}Data {
  name?: string;
}

class Update${moduleName}Request extends FormRequest<Update${moduleName}Data> {
  protected parse(payload: unknown): Update${moduleName}Data {
    const data = validateObject(payload, {
      name: [stringRule(), minLength(1), maxLength(120)],
    });

    return data.name === undefined ? {} : { name: data.name };
  }
}

export default Update${moduleName}Request;
export type { Update${moduleName}Data };
`,
		],
		[
			'resources.ts',
			`import { toPaginatedResourceCollection, toResourceCollection } from "@getstrata/core/http/resources";
import type { PaginationMeta } from "@getstrata/core/pagination";
import type { ${moduleName}Record } from "./models/${moduleName}";

interface ${moduleName}Resource {
  id: number;
  name: string;
}

function to${moduleName}Resource(record: ${moduleName}Record): ${moduleName}Resource {
  return {
    id: record.id,
    name: record.name,
  };
}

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
			`import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import type { BusinessRequestPorts, BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import type { CachedJson } from "@getstrata/core/contracts/di";
import { NotFoundError } from "@getstrata/core/errors/http";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import { createdResponse, jsonResponse, noContentResponse } from "@getstrata/core/http/response";
import type { RouteRequest } from "@getstrata/core/http/route";
import { securedBindRouteModel } from "@getstrata/core/http/securedRouteModelBinding";
import { buildRequestCacheKey } from "@getstrata/core/http/validation";
import { ${moduleName} } from "../../models/${moduleName}";
import {
  to${moduleName}PaginatedResourceCollection,
  to${moduleName}Resource,
} from "../../resources";
import Store${moduleName}Request from "../requests/Store${moduleName}Request";
import Update${moduleName}Request from "../requests/Update${moduleName}Request";

type ${moduleName}RecordRequest = RouteRequest<{ id: string }>;

const ${moduleIdentifier.toUpperCase()}_CACHE_TAG = "${pluralSlug}";

/** One controller per application. Request state arrives in each action's ports. */
class ${moduleName}Controller {
  constructor(
    private readonly kernel: Pick<HttpKernel, "routeModelBindingPorts">,
    private readonly cachedJson: CachedJson,
  ) {}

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

  readonly show: BusinessRouteHandler<${moduleName}RecordRequest> = (request, ports) =>
    this.bind(ports, "view", async (_request, record) => jsonResponse(to${moduleName}Resource(record.toObject())))(request);

  readonly update: BusinessRouteHandler<${moduleName}RecordRequest> = (request, ports) =>
    this.bind(ports, "update", async (bound, record) => {
      const updated = await record.update(await new Update${moduleName}Request().validate(bound));

      return jsonResponse(to${moduleName}Resource(updated.toObject()));
    })(request);

  readonly destroy: BusinessRouteHandler<${moduleName}RecordRequest> = (request, ports) =>
    this.bind(ports, "delete", async (_request, record) => {
      await record.delete();

      return noContentResponse();
    })(request);

  /** Load the record with this request's database and authorize it before the action runs. */
  private bind(
    { database, auth }: BusinessRequestPorts,
    action: "view" | "update" | "delete",
    handler: (request: ${moduleName}RecordRequest, record: ${moduleName}) => Promise<Response>,
  ) {
    return securedBindRouteModel(
      "id",
      (id) => database.model(${moduleName}).findOrFail(id, () => new NotFoundError("${moduleName} not found.")),
      { resource: "${moduleSlug}", action },
      handler,
      this.kernel.routeModelBindingPorts(auth),
    );
  }
}

export default ${moduleName}Controller;
`,
		],
		[
			'routes.ts',
			`import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import type { AppRouteDeclarations, CachedJson } from "@getstrata/core/contracts/di";
import ${moduleName}Controller from "./http/controllers/${moduleName}Controller";

function create${moduleName}Routes(
  cachedJson: CachedJson,
  kernel: HttpKernel,${withWeb ? '\n  apiPrefix = "/api/v1",' : ''}
) {
  const controller = new ${moduleName}Controller(kernel, cachedJson);${withWeb ? `\n\n  const apiBase = \`\${apiPrefix}/${pluralSlug}\`;` : ''}

  return {
    ${withWeb ? '[apiBase]' : `"/${pluralSlug}"`}: {
      GET: kernel.route(controller.index, { auth: "required", ability: "${pluralSlug}:list", policy: { resource: "${moduleSlug}", action: "viewAny" } }),
      POST: kernel.route(controller.store, { auth: "required", ability: "${pluralSlug}:create", policy: { resource: "${moduleSlug}", action: "create" } }),
    },
    ${withWeb ? `[\`\${apiBase}/:id\`]` : `"/${pluralSlug}/:id"`}: {
      GET: kernel.route(controller.show, { auth: "required", ability: "${pluralSlug}:view" }),
      PATCH: kernel.route(controller.update, { auth: "required", ability: "${pluralSlug}:update" }),
      DELETE: kernel.route(controller.destroy, { auth: "required", ability: "${pluralSlug}:delete" }),
    },
  } satisfies AppRouteDeclarations;
}

export { create${moduleName}Routes };
`,
		],
		[
			'index.ts',
			`import { type AppModule } from "@getstrata/bootstrap/contracts";
import ${moduleName}Controller from "./http/controllers/${moduleName}Controller";
import { ${moduleName} } from "./models/${moduleName}";
import ${moduleName}Policy from "./policies/${moduleName}Policy";
import { create${moduleName}Routes } from "./routes";${
				withWeb
					? `
import { create${moduleName}WebRoutes } from "./webRoutes";`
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
  policies: { "${moduleSlug}": new ${moduleName}Policy() },
  routes({ cachedJson, kernel${withWeb ? ', apiPrefix' : ''} }) {
    return create${moduleName}Routes(cachedJson, kernel${withWeb ? ', apiPrefix' : ''});
  },${
		withWeb
			? `
  webRoutes({ dependencies, kernel }) {
    return create${moduleName}WebRoutes(dependencies, kernel);
  },`
			: ''
	}
};

export default ${moduleVariable};
export { ${moduleName}Controller };
export { default as Store${moduleName}Request } from "./http/requests/Store${moduleName}Request";
export { default as Update${moduleName}Request } from "./http/requests/Update${moduleName}Request";
export {
  to${moduleName}PaginatedResourceCollection,
  to${moduleName}Resource,
  to${moduleName}ResourceCollection,
} from "./resources";
export { create${moduleName}Routes } from "./routes";${
				withWeb
					? `
export { create${moduleName}WebRoutes } from "./webRoutes";`
					: ''
			}
export { ${moduleName} } from "./models/${moduleName}";
export type { ${moduleName}Record } from "./models/${moduleName}";
`,
		],
	]);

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
import { ${moduleName} } from "../../models/${moduleName}";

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
			`import { resolveService, type AppDependencies, type AppRouteDeclarations } from "@getstrata/core/contracts/di";
import { CORE_VIEW_RENDERER_TOKEN } from "@getstrata/core/view";
import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import ${moduleName}WebController from "./http/controllers/${moduleName}WebController";

function create${moduleName}WebRoutes(dependencies: AppDependencies, kernel: HttpKernel) {
  const controller = new ${moduleName}WebController(resolveService(dependencies, CORE_VIEW_RENDERER_TOKEN).namespace("${pluralSlug}"));

  return {
    "/${pluralSlug}": {
      GET: kernel.route(controller.index, { surface: "web", auth: "required", ability: "${pluralSlug}:list", policy: { resource: "${moduleSlug}", action: "viewAny" } }),
    },
  } satisfies AppRouteDeclarations;
}

export { create${moduleName}WebRoutes };
`,
		);
	}

	return { files, webFiles, viewFiles, pluralSlug, tableName };
}

export { moduleAbilities, renderModuleScaffold };
