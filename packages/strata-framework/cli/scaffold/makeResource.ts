import { existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { pluralize } from '#core/database/inflection';

import { assertRequestable, declaredFields, takeOption } from './declaredFields.ts';
import { FIELD_COMPONENT } from './fieldComponent.ts';
import { type FieldSpec, isClientSet, NAME_FIELD } from './fields.ts';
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
import { audience, policyScaffold, policySummary } from './makePolicy';
import { parentFixtures } from './relations.ts';
import { ownerEntry, presenterFields, renderRequest } from './renderFields.ts';
import { importPath as sourcePath } from './renderModel.ts';
import { renderResourceTest, type WebPages } from './renderResourceTest';
import {
	formFields,
	renderCreatePage,
	renderEditPage,
	renderFieldsComponent,
	renderIndexPage,
	renderWebController,
} from './renderWebPages.ts';
import { addRoute } from './routeFile.ts';
import { scaffoldArguments, writeScaffoldFiles } from './scaffoldFile';
import {
	assertAccounts,
	assertUnreservedTableName,
	scaffoldChoices,
	toCamelCase,
	toKebabCase,
	toPascalCase,
} from './utils';

const command = 'make:resource';

const crud = '--crud';

const web = '--web';

function importPath(from: string[], to: string[]): string {
	const path = relative(dirname(join(...from)), join(...to))
		.split(sep)
		.join('/');

	return JSON.stringify(path.startsWith('../') ? path : `./${path}`);
}

/** What `--parent` adds to a resource: the column, and how the route and controller name it. */
async function planNesting(model: string, given: readonly FieldSpec[] | undefined) {
	if (!/^[A-Z][A-Za-z0-9]*$/.test(model)) {
		throw new Error('--parent names a model class, such as --parent=Product.');
	}

	const param = toKebabCase(model).replaceAll('-', '_');

	const column = `${param}_id`;

	const own = given ?? [NAME_FIELD];

	const declared = own.find((spec) => spec.name === column);

	const [field] = declared ? [declared] : await declaredFields(`${param}:belongsTo:${model}`);

	const related = field?.relation?.related;

	if (!field || related?.className !== model || field.nullable) {
		throw new Error(`With --parent=${model}, ${column} is a required ${param}:belongsTo:${model}.`);
	}

	if (field.owner) {
		throw new Error(
			`--parent=${model} would let the URL name the owner of a record, which is the signed-in user. Write nested routes for it yourself.`,
		);
	}

	if (!own.some((spec) => spec.name !== column)) {
		throw new Error(`--fields needs a field besides the parent ${param}.`);
	}

	// The policy mirrors the model: models/Shop/LineItem.ts answers to policies/Shop/LineItemPolicy.ts.
	const segments = relative(process.cwd(), related.file).split(sep);

	const folder = segments.lastIndexOf('models');

	const policyName = `${segments.at(-1)?.replace(/\.ts$/, '')}Policy`;

	const policy = segments.with(folder, 'policies').with(-1, `${policyName}.ts`);

	if (folder < 0 || !existsSync(join(process.cwd(), ...policy))) {
		const resource = segments
			.slice(folder + 1)
			.join('/')
			.replace(/\.ts$/, '');

		throw new Error(
			`--parent=${model} needs ${policyName} in ${policy.join('/')}: the nested routes ask it whether the visitor may view the parent. Create it with bun strata make:resource ${resource} --crud.`,
		);
	}

	const parentField: FieldSpec = { ...field, fromRoute: true };

	return {
		model,
		param,
		column,
		route: toKebabCase(related.table),
		key: related.key === 'id' ? 'parent.id' : `parent.get("${related.key}")`,
		segments,
		policy,
		policyName,
		fields: [...own.filter((spec) => spec.name !== column), parentField],
	};
}

async function makeResourceCommand(...input: string[]): Promise<void> {
	const { value: fieldList, rest: withoutFields } = takeOption(input, '--fields');

	const { value: parentName, rest: withoutParent } = takeOption(withoutFields, '--parent');

	const { value: allowed, rest: args } = takeOption(withoutParent, '--allow');

	const parsed = scaffoldArguments(command, args, [crud, web]);

	const [name] = parsed;

	if (new Set(args).size !== args.length) {
		throw new Error('Specify --crud and --web only once.');
	}

	// Pages need the whole resource behind them, so `--web` asks for it.
	const withWeb = args.includes(web);

	if (!withWeb && !args.includes(crud)) {
		const option = [
			['--fields', fieldList],
			['--parent', parentName],
			['--allow', allowed],
		].find(([, value]) => value !== undefined)?.[0];

		if (option) {
			throw new Error(`${option} requires --crud.`);
		}

		return (await templateMaker(command)())(...args);
	}

	const parts = name.split('/');

	assertModelName(parts, `${command} ${crud}`);

	const table = defaultModelTable(parts);

	assertUnreservedTableName(table, `${command} ${crud}`);

	await assertAccounts(`${command} ${crud}`);

	const choices = await scaffoldChoices();

	const tenancy = choices?.tenancy;

	if (withWeb && choices?.views === false) {
		throw new Error(`${command} ${web} needs an application with pages: frontend "react".`);
	}

	if (withWeb && parentName !== undefined) {
		throw new Error(`${command} ${web} does not write nested pages: leave out --parent or --web.`);
	}

	const rls = tenancy === 'rls';

	const classParts = parts.map(toPascalCase);

	const groups = classParts.slice(0, -1);

	const given =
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

	const nesting = parentName === undefined ? undefined : await planNesting(parentName, given);

	const declared = nesting?.fields ?? given;

	const fields = declared ?? [NAME_FIELD];

	/** What a request may set: the route names the parent, and the session the owner. */
	const requested = fields.filter(isClientSet);

	assertRequestable(requested, `${command} ${crud}`);

	const allow = audience(allowed, fields);

	const ownerColumn = allow === 'owner' ? fields.find((spec) => spec.owner)?.name : undefined;

	/** The records a collection lists: with an owner policy, the signed-in user's own. */
	const owned = ownerColumn ? `.where({ ${ownerColumn}: Number(user.id) })` : '';

	const inForm = withWeb ? formFields(requested) : [];

	const leaf = classParts.at(-1);

	const model = modelScaffold(classParts, table, 'id', 'number', {
		migration: true,
		resource: true,
		rls,
		fields: declared,
	});

	const migration = migrationScaffold(table, 'id', 'number', tenancy, { fields: declared });

	const requestName = `Store${leaf}Request`;

	const updateName = `Update${leaf}Request`;

	const controllerName = `${leaf}Controller`;

	const presenterName = `to${leaf}Resource`;

	const policyName = `${leaf}Policy`;

	/** The model as a request imports it. */
	const uniqueModel = {
		name: model.name,
		from: importPath(['src', 'http', 'requests', ...groups, `${requestName}.ts`], model.segments),
	};

	const requestFile = {
		label: 'Request',
		segments: ['src', 'http', 'requests', ...groups, `${requestName}.ts`],
		content: renderRequest(requestName, requested, {
			tenant: rls,
			web: withWeb,
			model: uniqueModel,
		}),
	};

	const update = {
		label: 'Request',
		segments: ['src', 'http', 'requests', ...groups, `${updateName}.ts`],
		content: renderRequest(updateName, requested, {
			partial: true,
			tenant: rls,
			web: withWeb,
			model: uniqueModel,
		}),
	};

	const route = toKebabCase(table);

	// What `resource()` names the routes of `/${route}`.
	const routeName = toCamelCase(route);

	const policy = policyScaffold(
		groups,
		policyName,
		pluralize(toKebabCase(leaf ?? '')) === route ? undefined : route,
		rls,
		{
			allow,
			ownerColumn,
			model: {
				name: model.name,
				from: importPath(['src', 'policies', ...groups, `${policyName}.ts`], model.segments),
			},
		},
	);

	const controller = ['src', 'http', 'controllers', ...groups, `${controllerName}.ts`];

	const presenter = ['src', 'http', 'resources', ...groups, `${leaf}Resource.ts`];

	const routes = ['src', 'routes', 'api.ts'];

	const test = ['tests', 'feature', ...groups, `${leaf}Resource.test.ts`];

	const owner = ownerEntry(fields);

	/** What `store` sets beside the input. */
	const forced = [nesting && `${nesting.column}: ${nesting.key}`, owner].filter(Boolean).join(', ');

	const storeArguments = forced ? `input, { ${forced} }` : 'input';

	const user = owner ? ', user' : '';

	const presented = presenterFields(
		fields,
		'  id: { schema: { type: "integer" }, read: (record) => record.id },',
	);

	const parents = await parentFixtures(fields);

	/** The create page and its form. */
	function webTest(): WebPages {
		const component = `Create${leaf}`;

		return {
			page: {
				target: `${routeName}.create`,
				component: {
					name: component,
					from: importPath(test, ['resources', 'js', 'pages', route, 'create.tsx']),
				},
				props: '{}',
			},
			form: {
				store: `${routeName}.store`,
				redirect: `/${route}`,
				back: `/${route}/create`,
				index: `${routeName}.index`,
				edit: `${routeName}.edit`,
				update: `${routeName}.update`,
				destroy: `${routeName}.destroy`,
				list: `api.${routeName}.index`,
				show: `api.${routeName}.show`,
			},
		};
	}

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
				routes: `api.${routeName}`,
				table,
				model: { name: model.name, from: importPath(test, model.segments) },
				rls,
				allow,
				fields,
				parents,
				nested: nesting && { column: nesting.column, param: nesting.param },
				web: withWeb ? webTest() : undefined,
				specifier: (file) => sourcePath(join(process.cwd(), ...test), file),
			}),
		},
		{
			label: 'Presenter',
			segments: presenter,
			content: `import { defineJsonResource${presented.dates ? ', serializeDate' : ''} } from "@getstrata/framework/http";
import type { ${model.name} as ResourceModel } from ${importPath(presenter, model.segments)};

export const ${presenterName} = defineJsonResource<ResourceModel>()({
${presented.entries}
});
`,
		},
		{
			label: 'Controller',
			segments: controller,
			content: `import type { Context } from "@getstrata/framework/routes";
import { ${model.name} as ResourceModel } from ${importPath(controller, model.segments)};${
				nesting
					? `\nimport type { ${nesting.model} } from ${importPath(controller, nesting.segments)};`
					: ''
			}
import type ${requestName} from ${importPath(controller, requestFile.segments)};
import type ${updateName} from ${importPath(controller, update.segments)};

export class ${controllerName} {
${
	nesting
		? `  index({ parent, page${ownerColumn ? ', user' : ''} }: Context<{ parent: ${nesting.model} }>) {
    return ResourceModel.query()
      .where({ ${nesting.column}: ${nesting.key} })${owned}
      .orderBy({ id: "asc" })
      .paginate(page);
  }

  // The parent is the one in the URL, which the visitor may view: never one the body names.
  store({ parent, input${user} }: Context<{ parent: ${nesting.model}; input: typeof ${requestName} }>) {
    return ResourceModel.create(${storeArguments});
  }`
		: `  index({ page${ownerColumn ? ', user' : ''} }: Context) {
    return ResourceModel.query()${owned}.orderBy({ id: "asc" }).paginate(page);
  }

  store({ input${user} }: Context<{ input: typeof ${requestName} }>) {
    return ResourceModel.create(${storeArguments});
  }`
}

  show({ record }: Context<{ record: ResourceModel }>) {
    return record;
  }

  update({ record, input }: Context<{ record: ResourceModel; input: typeof ${updateName} }>) {
    return record.update(input);
  }

  async destroy({ record }: Context<{ record: ResourceModel }>) {
    await record.delete();
  }
}
`,
		},
	];

	// Files of one group share their names with other groups; the routes file binds each apart.
	const prefix = groups.join('');

	const pages = withWeb ? webScaffold() : undefined;

	function webScaffold() {
		const controllerName = `${leaf}WebController`;

		const directory = ['resources', 'js', 'pages', route];

		const page = (name: string) => [...directory, `${name}.tsx`];

		const component = [
			'resources',
			'js',
			'components',
			`${toKebabCase(`${prefix}${leaf}`)}-fields.tsx`,
		];

		const controller = ['src', 'http', 'controllers', ...groups, `${controllerName}.ts`];

		const field = ['resources', 'js', 'components', 'field.tsx'];

		const unquoted = (from: string[], to: string[]) => importPath(from, to).slice(1, -1);

		const names = {
			leaf: leaf ?? '',
			path: route,
			route: routeName,
			record: toCamelCase(leaf ?? ''),
			presenter: presenterName,
			presenterFrom: {
				page: unquoted(page('index'), presenter),
				component: unquoted(component, presenter),
			},
			componentFrom: unquoted(page('create'), component),
		};

		const view = (label: string, segments: string[], content: string) => ({
			label,
			segments,
			content,
		});

		return {
			controllerName,
			controller,
			files: [
				// Shared by every form of the application, which may have changed it.
				...(existsSync(field.join('/')) ? [] : [view('Component', field, FIELD_COMPONENT)]),
				view('Fields', component, renderFieldsComponent(names, inForm)),
				view('Page', page('index'), renderIndexPage(names, inForm)),
				view('Page', page('create'), renderCreatePage(names, inForm)),
				view('Page', page('edit'), renderEditPage(names, inForm)),
				view(
					'Web controller',
					controller,
					renderWebController(names, {
						controller: controllerName,
						store: requestName,
						owner,
						ownerColumn,
						lines: [
							`import { ${model.name} as ResourceModel } from ${importPath(controller, model.segments)};`,
							`import type ${requestName} from ${importPath(controller, requestFile.segments)};`,
							`import { ${presenterName} } from ${importPath(controller, presenter)};`,
							`import Create from ${importPath(controller, page('create'))};`,
							`import Edit from ${importPath(controller, page('edit'))};`,
							`import Index from ${importPath(controller, page('index'))};`,
						],
					}),
				),
			],
		};
	}

	await writeScaffoldFiles([...files, ...(pages?.files ?? [])], migration.validate);

	for (const file of [...files, ...(pages?.files ?? [])]) {
		console.log(`Created ${file.label.toLowerCase()}: ${file.segments.join('/')}`);
	}

	console.log(
		`${policySummary(policyName, allow, rls)} Members may be issued API tokens for the abilities ${route}:list, :view, :create, :update and :delete.`,
	);
	printInverseRelations(model.name, model.segments, declared);

	const from = (segments: string[]) => sourcePath(join(...routes), join(...segments)).slice(1, -1);

	const bound = {
		controller: `${prefix}${controllerName}`,
		model: classParts.join(''),
		store: `Store${classParts.join('')}Request`,
		update: `Update${classParts.join('')}Request`,
		presenter: `to${classParts.join('')}Resource`,
	};

	await addRoute(join(...routes), {
		key: routeName,
		builder: 'resource',
		declaration: `resource("${nesting ? `/${nesting.route}/:${nesting.param}` : ''}/${route}", ${bound.controller}, { model: ${bound.model}, ${nesting ? `parent: ${nesting.model}, ` : ''}input: { store: ${bound.store}, update: ${bound.update} }, output: ${bound.presenter}, actions: { show: { etag: true } } })`,
		imports: [
			{ name: controllerName, local: bound.controller, from: from(controller) },
			{ name: model.name, local: bound.model, from: from(model.segments) },
			{ local: bound.store, from: from(requestFile.segments) },
			{ local: bound.update, from: from(update.segments) },
			{ name: presenterName, local: bound.presenter, from: from(presenter) },
			...(nesting
				? [{ name: nesting.model, local: nesting.model, from: from(nesting.segments) }]
				: []),
		],
	});

	console.log(
		`Added ${nesting ? `/${nesting.route}/:${nesting.param}` : ''}/${route} to ${routes.join('/')}`,
	);

	if (pages) {
		const webRoutes = ['src', 'routes', 'web.ts'];

		const webFrom = (segments: string[]) =>
			sourcePath(join(...webRoutes), join(...segments)).slice(1, -1);

		const webController = `${prefix}${pages.controllerName}`;

		await addRoute(join(...webRoutes), {
			key: routeName,
			builder: 'resource',
			declaration: `resource("/${route}", ${webController}, { model: ${bound.model}, input: { store: ${bound.store}, update: ${bound.store} }, only: ["index", "create", "store", "edit", "update", "destroy"] })`,
			imports: [
				{ name: pages.controllerName, local: webController, from: webFrom(pages.controller) },
				{ name: model.name, local: bound.model, from: webFrom(model.segments) },
				{ local: bound.store, from: webFrom(requestFile.segments) },
			],
		});
		console.log(`Added /${route} to ${webRoutes.join('/')}`);
	}

	console.log('Review the generated schema before bun strata migrate.');
}

export { makeResourceCommand };
