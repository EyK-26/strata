import { existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { assertRequestable, declaredFields, takeOption } from './declaredFields.ts';
import { NAME_FIELD } from './fields.ts';
import { printInverseRelations } from './inverseRelations.ts';
import { templateMaker } from './makeApplication';
import {
	assertModelName,
	defaultModelTable,
	migrationScaffold,
	modelFactory,
	modelScaffold,
	modelSeeder,
	modelSegments,
} from './makeModel';
import { policyScaffold } from './makePolicy';
import { parentFixtures } from './relations.ts';
import { presenterFields, renderRequest } from './renderFields.ts';
import { importPath as sourcePath } from './renderModel.ts';
import { renderResourceTest } from './renderResourceTest';
import { scaffoldArguments, writeScaffoldFiles } from './scaffoldFile';
import {
	assertUnreservedTableName,
	moduleDirectory,
	scaffoldChoices,
	toKebabCase,
	toPascalCase,
} from './utils';

const command = 'make:resource';

const crud = '--crud';

function importPath(from: string[], to: string[]): string {
	const path = relative(dirname(join(...from)), join(...to))
		.split(sep)
		.join('/');

	return JSON.stringify(path.startsWith('../') ? path : `./${path}`);
}

async function makeResourceCommand(...input: string[]): Promise<void> {
	const { value: fieldList, rest: args } = takeOption(input, '--fields');

	const parsed = scaffoldArguments(command, args, [crud, '--register']);

	if (!parsed) {
		return;
	}

	const [name] = parsed;

	if (new Set(args).size !== args.length) {
		throw new Error('Specify --crud only once and --register only once.');
	}

	if (!args.includes(crud)) {
		if (args.includes('--register') || fieldList !== undefined) {
			throw new Error(
				`${args.includes('--register') ? '--register' : '--fields'} requires --crud.`,
			);
		}

		return (await templateMaker(command)())(...args);
	}

	const parts = name.split('/');

	assertModelName(parts, `${command} ${crud}`);

	const table = defaultModelTable(parts);

	assertUnreservedTableName(table, `${command} ${crud}`);

	const choices = await scaffoldChoices();

	const tenancy = choices?.tenancy;

	const rls = tenancy === 'rls';

	const classParts = parts.map(toPascalCase);

	const groups = classParts.slice(0, -1);

	const declared =
		fieldList === undefined
			? undefined
			: await declaredFields(fieldList, {
					className: classParts.join(''),
					segments: modelSegments(classParts),
					table,
					key: 'id',
					keyType: 'number',
					tenant: rls,
				});

	const fields = declared ?? [NAME_FIELD];

	assertRequestable(fields, `${command} ${crud}`);

	const leaf = classParts.at(-1);

	const model = modelScaffold(classParts, table, 'id', 'number', {
		migration: true,
		resource: true,
		rls,
		fields: declared,
	});

	const migration = migrationScaffold(table, 'id', 'number', tenancy, {
		fields: declared,
		command: `${command} ${crud}`,
	});

	const requestName = `Store${leaf}Request`;

	const updateName = `Update${leaf}Request`;

	const controllerName = `${leaf}Controller`;

	const presenterName = `to${leaf}Resource`;

	const policyName = `${leaf}Policy`;

	const routeName = `create${model.name}Routes`;

	const route = toKebabCase(table);

	const requestFile = {
		label: 'Request',
		segments: ['src', 'http', 'requests', ...groups, `${requestName}.ts`],
		content: renderRequest(requestName, fields, { tenant: rls }),
	};

	const update = {
		label: 'Request',
		segments: ['src', 'http', 'requests', ...groups, `${updateName}.ts`],
		content: renderRequest(updateName, fields, { partial: true, tenant: rls }),
	};

	const policy = policyScaffold(groups, policyName);

	const controller = ['src', 'http', 'controllers', ...groups, `${controllerName}.ts`];

	const presenter = ['src', 'http', 'resources', ...groups, `${leaf}Resource.ts`];

	const routes = ['src', 'routes', ...groups, `${route}.ts`];

	const entry = await moduleDirectory(`resource-${route}`);

	if (existsSync(entry)) {
		throw new Error(`Resource module already exists: ${entry}`);
	}

	const manifest = [...relative(process.cwd(), entry).split(sep), 'index.ts'];

	const test = ['tests', 'feature', ...groups, `${leaf}Resource.test.ts`];

	const presented = presenterFields(
		fields,
		'  id: { schema: { type: "integer" }, read: (record) => record.id },',
	);

	const parents = await parentFixtures(fields);

	const files = [
		model,
		migration,
		requestFile,
		update,
		policy,
		modelFactory(classParts, 'id', 'number', rls, true, true, declared),
		modelSeeder(name, model.name, model.segments, undefined, declared),
		{
			label: 'Feature test',
			segments: test,
			content: renderResourceTest({
				route,
				policyName,
				createApp: importPath(test, ['src', 'bootstrap', 'createApp.ts']),
				policy: importPath(test, policy.segments),
				rls,
				cookies: choices?.views === true,
				fields,
				parents,
				specifier: (file) => sourcePath(join(process.cwd(), ...test), file),
			}),
		},
		{
			label: 'Resource module',
			segments: manifest,
			content: `import type {AppModule} from "@getstrata/bootstrap/contracts";
import {resourceAbilities} from "@getstrata/core/http/resources";
import {${model.name} as ResourceModel} from ${importPath(manifest, model.segments)};
import ${policyName} from ${importPath(manifest, policy.segments)};
import {${routeName}} from ${importPath(manifest, routes)};

export default {
  name: "resource-${route}",
  models: [ResourceModel],
  // Members may be issued API tokens with these abilities; ${policyName} decides who may act.
  abilities: {member: resourceAbilities("${route}")},
  policies: {"${route}": new ${policyName}()},
  routes: ${routeName},
} satisfies AppModule;
`,
		},
		{
			label: 'Presenter',
			segments: presenter,
			content: `import { defineJsonResource${presented.dates ? ', serializeDate' : ''} } from "@getstrata/core/http/resources";
import type { ${model.name} as ResourceModel } from ${importPath(presenter, model.segments)};

export const ${presenterName} = defineJsonResource<ResourceModel>()({
${presented.entries}
});
`,
		},
		{
			label: 'Controller',
			segments: controller,
			content: `import { ${model.name} as ResourceModel } from ${importPath(controller, model.segments)};
import type ${requestName} from ${importPath(controller, requestFile.segments)};
import type ${updateName} from ${importPath(controller, update.segments)};

export class ${controllerName} {
  index() {
    return ResourceModel.query().orderBy({ id: "asc" });
  }

  store(values: ReturnType<${requestName}["validatePayload"]>) {
    return ResourceModel.create(values);
  }

  show(record: ResourceModel) {
    return record;
  }

  update(values: ReturnType<${updateName}["validatePayload"]>, record: ResourceModel) {
    return record.update(values);
  }

  async destroy(record: ResourceModel) {
    await record.delete();
  }
}
`,
		},
		{
			label: 'Routes',
			segments: routes,
			content: `import type { ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import { resourceController } from "@getstrata/core/http/resources";
import { ${controllerName} } from ${importPath(routes, controller)};
import ${requestName} from ${importPath(routes, requestFile.segments)};
import ${updateName} from ${importPath(routes, update.segments)};
import { ${presenterName} } from ${importPath(routes, presenter)};
import { ${model.name} as ResourceModel } from ${importPath(routes, model.segments)};

export function ${routeName}({ apiPrefix = "", kernel }: ModuleRouteContext) {
  const { controller, actions } = resourceController({
    controller: new ${controllerName}(),
    requests: { store: ${requestName}, update: ${updateName} },
    resource: ${presenterName},
  });

  return kernel.resource(apiPrefix + "/${route}", {
    model: ResourceModel,
    policy: "${route}",
    controller,
    actions,
  });
}
`,
		},
	];

	await writeScaffoldFiles(files, migration.validate);

	for (const file of files) {
		console.log(`Created ${file.label.toLowerCase()}: ${file.segments.join('/')}`);
	}

	console.log(
		`${manifest.join('/')} registers ${model.name}, ${policyName} and ${routeName}, and grants members the API token abilities ${route}:list, :view, :create, :update and :delete. The policy denies every action until you implement it.`,
	);
	printInverseRelations(model.name, model.segments, declared);
	console.log('Review the generated schema before bun strata migrate.');
}

export { makeResourceCommand };
