import { pluralize } from '@getstrata/core/database/inflection';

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
			`http/requests/${moduleName}Request.ts`,
			`import { FormRequest } from "@getstrata/core/http/formRequest";
import { maxLength, minLength, required, stringRule, validateObject } from "@getstrata/core/validation/rules";

export class Save${moduleName}Request extends FormRequest<{ name: string }> {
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
			'index.ts',
			`import type { AppModule } from "@getstrata/bootstrap/contracts";
import { ${moduleName}Policy } from "./policies/${moduleName}Policy";
import { create${moduleName}Routes } from "./routes";

const ${moduleIdentifier}Module: AppModule = {
  name: "${moduleSlug}",
  order: 100,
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
			`import type { BusinessRequestPorts } from "@getstrata/bootstrap/persistenceContracts";
import type { AuthUser } from "@getstrata/core/auth/authContext";
import { NotFoundError } from "@getstrata/core/errors/http";
import { parsePaginationQuery } from "@getstrata/core/http/pagination";
import { noContentResponse, privateJsonResponse } from "@getstrata/core/http/response";
import type { RouteRequest } from "@getstrata/core/http/route";
import type { RouteModelBindingPorts } from "@getstrata/core/http/securedRouteModelBinding";
import { parsePositiveIntParam } from "@getstrata/core/http/validation";
import { ${moduleName} as ModuleModel } from "../../models/${moduleName}";
import { Save${moduleName}Request } from "../requests/${moduleName}Request";

export type RecordRequest = RouteRequest<{ id: string }>;

const input = new Save${moduleName}Request();

export class ${moduleName}Controller {
  constructor(
    private readonly database: BusinessRequestPorts["database"],
    private readonly authorize: RouteModelBindingPorts["authorize"],
    private readonly user: AuthUser | null,
    private readonly tenantId: number,
  ) {}

  readonly index = async (request: Request): Promise<Response> => {
    const page = parsePaginationQuery(request);

    const { data, meta } = await this.database.model(ModuleModel).query().paginate(page);

    return privateJsonResponse({ data: data.map(resource), meta });
  };

  readonly show = async (request: RecordRequest): Promise<Response> => {
    const record = await this.find(request);

    await this.authorize("${moduleSlug}", "view", this.user, record);

    return privateJsonResponse(resource(record));
  };

  readonly store = async (request: Request): Promise<Response> => {
    const data = await input.validate(request);

    const record = await this.database.model(ModuleModel).create(data, {
      tenant_id: this.tenantId,
    });

    return privateJsonResponse(resource(record), { status: 201 });
  };

  readonly update = async (request: RecordRequest): Promise<Response> => {
    const record = await this.find(request);

    await this.authorize("${moduleSlug}", "update", this.user, record);
    await record.update(await input.validate(request));

    return privateJsonResponse(resource(record));
  };

  readonly destroy = async (request: RecordRequest): Promise<Response> => {
    const record = await this.find(request);

    await this.authorize("${moduleSlug}", "delete", this.user, record);
    await record.delete();

    return noContentResponse();
  };

  private async find(request: RecordRequest) {
    const record = await this.database.model(ModuleModel).find(parsePositiveIntParam(request.params.id, "id"));

    if (!record) {
      throw new NotFoundError();
    }

    return record;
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
import type { BusinessRequestPorts } from "@getstrata/bootstrap/persistenceContracts";
import { ${moduleName}Controller, type RecordRequest } from "./http/controllers/${moduleName}Controller";

export function create${moduleName}Routes(kernel: HttpKernel) {
  const controller = ({ database, auth, established }: BusinessRequestPorts) => new ${moduleName}Controller(
    database,
    kernel.routeModelBindingPorts(auth).authorize,
    established.auth.user,
    established.tenant.id,
  );

  return {
    "/${collection}": {
      GET: kernel.route((request, ports) => controller(ports).index(request), { auth: "required", ability: "${collection}:list", policy: { resource: "${moduleSlug}", action: "viewAny" } }),
      POST: kernel.route((request, ports) => controller(ports).store(request), { auth: "required", ability: "${collection}:create", policy: { resource: "${moduleSlug}", action: "create" } }),
    },
    "/${collection}/:id": {
      GET: kernel.route((request: RecordRequest, ports) => controller(ports).show(request), { auth: "required", ability: "${collection}:view" }),
      PATCH: kernel.route((request: RecordRequest, ports) => controller(ports).update(request), { auth: "required", ability: "${collection}:update" }),
      DELETE: kernel.route((request: RecordRequest, ports) => controller(ports).destroy(request), { auth: "required", ability: "${collection}:delete" }),
    },
  };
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
