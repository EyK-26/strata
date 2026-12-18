import { pluralize } from '@getstrata/core/database/inflection';

import { moduleAbilities } from './renderModule';
import { renderTableMigration } from './renderTableMigration';
import { RLS_MODULE_TABLE_PREFIX } from './utils';

interface RlsModuleNames {
	moduleSlug: string;
	moduleName: string;
	moduleIdentifier: string;
}

function renderRlsModuleScaffold(
	{ moduleSlug, moduleName, moduleIdentifier }: RlsModuleNames,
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
			`import { FormRequest } from "@getstrata/core/http/formRequest";
import { maxLength, minLength, required, stringRule, validateObject } from "@getstrata/core/validation/rules";

export class Store${moduleName}Request extends FormRequest<{ name: string }> {
  protected parse(payload: unknown): { name: string } {
    const data = validateObject(payload, {
      name: [required(), stringRule(), minLength(1), maxLength(120)],
    });

    return { name: data.name };
  }
}
`,
		],
		[
			`http/requests/Update${moduleName}Request.ts`,
			`import { FormRequest } from "@getstrata/core/http/formRequest";
import { maxLength, minLength, stringRule, validateObject } from "@getstrata/core/validation/rules";

export class Update${moduleName}Request extends FormRequest<{ name?: string }> {
  protected parse(payload: unknown): { name?: string } {
    const data = validateObject(payload, {
      name: [stringRule(), minLength(1), maxLength(120)],
    });

    return data.name === undefined ? {} : { name: data.name };
  }
}
`,
		],
		[
			'index.ts',
			`import type { AppModule } from "@getstrata/bootstrap/contracts";
import { ${moduleName} } from "./models/${moduleName}";
import { ${moduleName}Policy } from "./policies/${moduleName}Policy";
import { create${moduleName}Routes } from "./routes";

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
  policies: { "${moduleSlug}": new ${moduleName}Policy() },
  routes({ kernel }) {
    return create${moduleName}Routes(kernel);
  },
};

export default ${moduleIdentifier}Module;
`,
		],
		[
			`http/controllers/${moduleName}Controller.ts`,
			`import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import type { BusinessRequestPorts, BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import { NotFoundError } from "@getstrata/core/errors/http";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import { noContentResponse, privateJsonResponse } from "@getstrata/core/http/response";
import type { RouteRequest } from "@getstrata/core/http/route";
import { securedBindRouteModel } from "@getstrata/core/http/securedRouteModelBinding";
import { ${moduleName} as ModuleModel } from "../../models/${moduleName}";
import { Store${moduleName}Request } from "../requests/Store${moduleName}Request";
import { Update${moduleName}Request } from "../requests/Update${moduleName}Request";

export type RecordRequest = RouteRequest<{ id: string }>;

/** One controller per application. Request state arrives in each action's ports. */
export class ${moduleName}Controller {
  constructor(private readonly kernel: Pick<HttpKernel, "routeModelBindingPorts">) {}

  readonly index: BusinessRouteHandler = async (request, { database }) => {
    const { data, meta } = await database.model(ModuleModel).query().paginate(parsePaginationQuery(request));

    return privateJsonResponse({ data: data.map(resource), meta });
  };

  readonly store: BusinessRouteHandler = async (request, { database, established }) => {
    const values = await new Store${moduleName}Request().validate(request);

    const record = await database.model(ModuleModel).create(values, {
      tenant_id: established.tenant.id,
    });

    return privateJsonResponse(resource(record), { status: 201 });
  };

  readonly show: BusinessRouteHandler<RecordRequest> = (request, ports) =>
    this.bind(ports, "view", async (_request, record) => privateJsonResponse(resource(record)))(request);

  readonly update: BusinessRouteHandler<RecordRequest> = (request, ports) =>
    this.bind(ports, "update", async (bound, record) => {
      await record.update(await new Update${moduleName}Request().validate(bound));

      return privateJsonResponse(resource(record));
    })(request);

  readonly destroy: BusinessRouteHandler<RecordRequest> = (request, ports) =>
    this.bind(ports, "delete", async (_request, record) => {
      await record.delete();

      return noContentResponse();
    })(request);

  /**
   * Load the record with this request's tenant-scoped database and authorize it before the
   * action runs. Tenant records stay out of shared caches: no ETag, and If-Match is checked
   * only when the client sends one.
   */
  private bind(
    { database, auth }: BusinessRequestPorts,
    action: "view" | "update" | "delete",
    handler: (request: RecordRequest, record: ModuleModel) => Promise<Response>,
  ) {
    return securedBindRouteModel(
      "id",
      (id) => database.model(ModuleModel).findOrFail(id, () => new NotFoundError()),
      { resource: "${moduleSlug}", action, etag: false, requireIfMatch: false },
      handler,
      this.kernel.routeModelBindingPorts(auth),
    );
  }
}

function resource(record: ModuleModel) {
  return { id: record.get("id"), name: record.get("name") };
}
`,
		],
		[
			'routes.ts',
			`import type { HttpKernel } from "@getstrata/bootstrap/httpKernel";
import type { AppRouteDeclarations } from "@getstrata/core/contracts/di";
import { ${moduleName}Controller } from "./http/controllers/${moduleName}Controller";

export function create${moduleName}Routes(kernel: HttpKernel) {
  const controller = new ${moduleName}Controller(kernel);

  return {
    "/${collection}": {
      GET: kernel.route(controller.index, { auth: "required", ability: "${collection}:list", policy: { resource: "${moduleSlug}", action: "viewAny" } }),
      POST: kernel.route(controller.store, { auth: "required", ability: "${collection}:create", policy: { resource: "${moduleSlug}", action: "create" } }),
    },
    "/${collection}/:id": {
      GET: kernel.route(controller.show, { auth: "required", ability: "${collection}:view" }),
      PATCH: kernel.route(controller.update, { auth: "required", ability: "${collection}:update" }),
      DELETE: kernel.route(controller.destroy, { auth: "required", ability: "${collection}:delete" }),
    },
  } satisfies AppRouteDeclarations;
}
`,
		],
	]);

	const migration = renderTableMigration(migrationName, table, 'id SERIAL PRIMARY KEY', {
		index,
		key: 'id',
		extraColumns: ', name VARCHAR(120) NOT NULL',
	});

	return { files, migration };
}

export { renderRlsModuleScaffold };
