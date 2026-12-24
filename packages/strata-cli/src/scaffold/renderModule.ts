import { pluralize } from '@getstrata/core/database/inflection';

type ModuleRenderOptions = {
	moduleSlug: string;
	moduleName: string;
	moduleIdentifier: string;
	withWeb: boolean;
};

function moduleModelImport(name: string, reserved: readonly string[]) {
	return reserved.includes(name)
		? { imported: `${name} as ModuleModel`, local: 'ModuleModel' }
		: { imported: name, local: name };
}

/** A collection name as an object key. */
const routeKey = (collection: string) =>
	/^[A-Za-z_]\w*$/.test(collection) ? collection : JSON.stringify(collection);

/** Render module sources without consulting or changing the application filesystem. */
function renderModuleFormRequest(moduleName: string, action: 'Store' | 'Update'): string {
	const store = action === 'Store';

	return `import { FormRequest } from "@getstrata/core/http/formRequest";
import { maxLength, required, ${store ? '' : 'sometimes, '}stringRule } from "@getstrata/core/validation/rules";

export class ${action}${moduleName}Request extends FormRequest.rules({
  name: [${store ? '' : 'sometimes(), '}required(), stringRule(), maxLength(255)],
}) {}
`;
}

const moduleTable = (moduleSlug: string) => pluralize(moduleSlug).replaceAll('-', '_');

/** The files both tenancy profiles share: requests, output, controller and routes. */
function renderModuleHttp(
	moduleName: string,
	collection: string,
	{ rls }: { rls: boolean },
): [string, string][] {
	const controllerModel = moduleModelImport(moduleName, ['Context']);

	const model = controllerModel.local;

	return [
		[`http/requests/Store${moduleName}Request.ts`, renderModuleFormRequest(moduleName, 'Store')],
		[`http/requests/Update${moduleName}Request.ts`, renderModuleFormRequest(moduleName, 'Update')],
		[
			'resources.ts',
			`import { defineJsonResource } from "@getstrata/core/http/resources";
import type { ${moduleName} } from "./models/${moduleName}.ts";

export const to${moduleName}Resource = defineJsonResource<${moduleName}>()({
  id: { schema: { type: "integer", minimum: 1 }, read: (record) => record.id },
  name: { schema: { type: "string" }, read: (record) => record.get("name") },
});
`,
		],
		[
			`http/controllers/${moduleName}Controller.ts`,
			`import type { Context } from "@getstrata/bootstrap/routes";
import { ${controllerModel.imported} } from "../../models/${moduleName}.ts";
import type { Store${moduleName}Request } from "../requests/Store${moduleName}Request.ts";
import type { Update${moduleName}Request } from "../requests/Update${moduleName}Request.ts";

export class ${moduleName}Controller {
  index({ page }: Context) {
    return ${model}.query().paginate(page);
  }

  store({ input }: Context<{ input: typeof Store${moduleName}Request }>) {
    return ${model}.create(input);
  }

  show({ record }: Context<{ record: ${model} }>) {
    return record;
  }

  update({ record, input }: Context<{ record: ${model}; input: typeof Update${moduleName}Request }>) {
    return record.update(input);
  }

  async destroy({ record }: Context<{ record: ${model} }>) {
    await record.delete();
  }
}
`,
		],
		[
			'routes.ts',
			`import { defineRoutes, resource } from "@getstrata/bootstrap/routes";
import { ${moduleName}Controller } from "./http/controllers/${moduleName}Controller.ts";
import { Store${moduleName}Request } from "./http/requests/Store${moduleName}Request.ts";
import { Update${moduleName}Request } from "./http/requests/Update${moduleName}Request.ts";
import { ${moduleName} } from "./models/${moduleName}.ts";
import { to${moduleName}Resource } from "./resources.ts";

export const routes = defineRoutes({
  ${routeKey(collection)}: resource("/${collection}", ${moduleName}Controller, {
    model: ${moduleName},
    input: { store: Store${moduleName}Request, update: Update${moduleName}Request },
    output: to${moduleName}Resource,
    actions: {${rls ? '' : `\n      index: { cache: { tags: ["${collection}"] } },`}
      show: { etag: true },
    },
  }),
});
`,
		],
	];
}

/** The manifest both profiles share; `extra` is what only one of them declares. */
function renderModuleManifest(
	{ moduleSlug, moduleName, withWeb }: ModuleRenderOptions,
	extra = '',
): string {
	const model = moduleModelImport(moduleName, ['AppModule']);

	return `import type { AppModule } from "@getstrata/bootstrap/contracts";
import { definePolicies } from "@getstrata/core/auth/policy";
import { resourceAbilities } from "@getstrata/core/http/resources";
import { ${model.imported} } from "./models/${moduleName}.ts";
import ${moduleName}Policy from "./policies/${moduleName}Policy.ts";
import { routes } from "./routes.ts";${withWeb ? `\nimport { webRoutes } from "./webRoutes.ts";` : ''}

const module: AppModule = {
  name: "${moduleSlug}",
  order: 100,
  models: [${model.local}],
${extra}  // Members may be issued API tokens with these abilities; ${moduleName}Policy decides who may act.
  abilities: { member: resourceAbilities("${pluralize(moduleSlug)}") },
  policies: definePolicies({ "${pluralize(moduleSlug)}": new ${moduleName}Policy() }),
  routes,${withWeb ? '\n  webRoutes,' : ''}
};

export default module;
`;
}

function renderModuleScaffold(options: ModuleRenderOptions) {
	const { moduleSlug, moduleName, withWeb } = options;

	const pluralSlug = pluralize(moduleSlug);

	const tableName = moduleTable(moduleSlug);

	const policyModel = moduleModelImport(moduleName, ['AuthUser', 'Policy']);

	const files = new Map<string, string>([
		[
			`models/${moduleName}.ts`,
			`import { defineModel, field } from "@getstrata/core/database/model";

export class ${moduleName} extends defineModel({
  table: "${tableName}",
  fields: { id: field.number(), name: field.string() },
  defaultOrderBy: { column: "id", direction: "ASC" },
}) {
  static $fillable = ["name"] as const;
  static $timestamps = false;
}
`,
		],
		[
			`policies/${moduleName}Policy.ts`,
			`import type { AuthUser } from "@getstrata/core/auth/authContext";
import { Policy } from "@getstrata/core/auth/policy";
import type { ${policyModel.imported} } from "../models/${moduleName}.ts";

export default class ${moduleName}Policy extends Policy {
  /** Collection routes: may this user list ${pluralSlug} at all? */
  override viewAny(_user: AuthUser | null): boolean {
    return false;
  }

  override view(_user: AuthUser | null, _resource: ${policyModel.local}): boolean {
    return false;
  }

  override create(_user: AuthUser | null): boolean {
    return false;
  }

  override update(_user: AuthUser | null, _resource: ${policyModel.local}): boolean {
    return false;
  }

  override delete(_user: AuthUser | null, _resource: ${policyModel.local}): boolean {
    return false;
  }
}
`,
		],
		...renderModuleHttp(moduleName, pluralSlug, { rls: false }),
		[
			'index.ts',
			renderModuleManifest(
				options,
				`  tableName: "${tableName}",
  cacheTags: ["${pluralSlug}"],
`,
			),
		],
	]);

	const { webFiles, viewFiles } = renderModuleWebScaffold(moduleName, pluralSlug, withWeb);

	return { files, webFiles, viewFiles, pluralSlug, tableName };
}

function renderModuleWebScaffold(moduleName: string, pluralSlug: string, withWeb: boolean) {
	const webFiles = new Map<string, string>();

	const viewFiles = new Map<string, string>();

	if (withWeb) {
		const model = moduleModelImport(moduleName, [
			'Context',
			'ModuleServices',
			'NamespacedViewRenderer',
		]);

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
			`import type { Context, ModuleServices } from "@getstrata/bootstrap/routes";
import type { NamespacedViewRenderer } from "@getstrata/core/view";
import { ${model.imported} } from "../../models/${moduleName}.ts";
import { to${moduleName}Resource } from "../../resources.ts";

export class ${moduleName}WebController {
  private readonly views: NamespacedViewRenderer;

  constructor(services: ModuleServices) {
    this.views = services.views.namespace("${pluralSlug}");
  }

  async index({ request, page }: Context) {
    const result = await ${model.local}.query().paginate(page);

    return this.views.render(
      "index",
      { layout: { title: "${moduleName}s" }, records: result.data.map(to${moduleName}Resource), meta: result.meta },
      { request },
    );
  }
}
`,
		);

		webFiles.set(
			'webRoutes.ts',
			`import { defineRoutes, get } from "@getstrata/bootstrap/routes";
import { ${moduleName}WebController } from "./http/controllers/${moduleName}WebController.ts";

export const webRoutes = defineRoutes({
  ${routeKey(pluralSlug)}: get("/${pluralSlug}", [${moduleName}WebController, "index"], {
    auth: "required",
    ability: "${pluralSlug}:list",
    policy: { resource: "${pluralSlug}", action: "viewAny" },
  }),
});
`,
		);
	}

	return { webFiles, viewFiles };
}

export {
	moduleModelImport,
	renderModuleFormRequest,
	renderModuleHttp,
	renderModuleManifest,
	renderModuleScaffold,
	renderModuleWebScaffold,
	moduleTable,
};
export type { ModuleRenderOptions };
