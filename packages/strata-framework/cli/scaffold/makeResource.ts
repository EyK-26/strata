import { existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { pluralize } from '#core/database/inflection';

import type { CommandInput, StrataAppConfig } from '../types.ts';

import { assertRequestable, declaredFields } from './declaredFields.ts';
import { FIELD_COMPONENT } from './fieldComponent.ts';
import { type FieldSpec, isClientSet, NAME_FIELD } from './fields.ts';
import { printInverseRelations } from './inverseRelations.ts';
import { templateCommand } from './makeApplication';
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
	recordName,
	renderCreatePage,
	renderEditPage,
	renderFieldsComponent,
	renderIndexPage,
	renderWebController,
} from './renderWebPages.ts';
import { addRoute } from './routeFile.ts';
import { scaffoldNameParts, writeScaffoldFiles } from './scaffoldFile';
import {
	assertAccounts,
	importedAs,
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

/** What a model that exists says of its columns, which `--fields` would say again. */
async function readExisting(
	classParts: readonly string[],
	fieldList: string | undefined,
	options: Pick<CommandInput, 'environment'> & { readonly workspaces: boolean },
) {
	const name = classParts.join('');

	if (fieldList !== undefined) {
		throw new Error(
			`--fields is for a new model, and ${name} exists: change its columns with bun strata make:migration and then bun strata model:sync ${name}.`,
		);
	}

	const { existingModel } = await import('./existingModel.ts');

	return existingModel(name, modelSegments(classParts), options);
}

async function run(app: StrataAppConfig, input: CommandInput): Promise<void> {
	const { options } = input;

	const value = (name: string) => (options[name] === undefined ? undefined : String(options[name]));

	const fieldList = value('fields');

	const parentName = value('parent');

	const allowed = value('allow');

	const name = scaffoldNameParts(input.args.Name, command).join('/');

	// Pages need the whole resource behind them, so `--web` asks for it.
	const withWeb = options.web === true;

	if (!withWeb && !options.crud) {
		const option = ['fields', 'parent', 'allow'].find((given) => options[given] !== undefined);

		if (option) {
			throw new Error(`--${option} requires --crud.`);
		}

		await templateCommand(command)(app, { ...input, options: {} });

		return;
	}

	const parts = name.split('/');

	assertModelName(parts, `${command} ${crud}`);

	let table = defaultModelTable(parts);

	await assertAccounts(`${command} ${crud}`);

	const choices = await scaffoldChoices();

	if (withWeb && choices?.views === false) {
		throw new Error(`${command} ${web} needs an application with pages: frontend "react".`);
	}

	if (withWeb && parentName !== undefined) {
		throw new Error(`${command} ${web} does not write nested pages: leave out --parent or --web.`);
	}

	const workspaces = choices?.workspaces === true;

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
					workspace: workspaces,
				});

	const modelFile = modelSegments(classParts);

	const existing = existsSync(join(process.cwd(), ...modelFile));

	const written = ['src', 'http', 'controllers', ...groups, `${classParts.at(-1)}Controller.ts`];

	// Refused before the database is read: the resource is there.
	if (existing && existsSync(join(process.cwd(), ...written))) {
		throw new Error(`Controller already exists: ${written.join('/')}; overwrite refused.`);
	}

	const current = existing
		? await readExisting(classParts, fieldList, { workspaces, environment: input.environment })
		: undefined;

	if (current && parentName !== undefined) {
		const column = `${toKebabCase(parentName).replaceAll('-', '_')}_id`;

		if (!current.fields.some((spec) => spec.name === column)) {
			throw new Error(
				`--parent=${parentName}: ${classParts.join('')} has no column ${column}. Add it with make:migration, then model:sync.`,
			);
		}
	}

	const nesting =
		parentName === undefined ? undefined : await planNesting(parentName, current?.fields ?? given);

	const declared = nesting?.fields ?? current?.fields ?? given;

	const fields = declared ?? [NAME_FIELD];

	/** What a request may set: the route names the parent, and the session the owner. */
	const requested = fields.filter(isClientSet);

	assertRequestable(requested, `${command} ${crud}`);

	const allow = audience(allowed, fields);

	const ownerColumn = allow === 'owner' ? fields.find((spec) => spec.owner)?.name : undefined;

	/** The records a collection lists: with an owner policy, the signed-in user's own. */
	const owned = ownerColumn ? `.where({ ${ownerColumn}: user.id })` : '';

	const inForm = withWeb ? formFields(requested) : [];

	const leaf = classParts.at(-1);

	table = current?.table ?? table;

	const model = current
		? { name: classParts.join(''), segments: modelFile }
		: modelScaffold(classParts, table, 'id', 'number', {
				migration: true,
				workspaces,
				fields: declared,
			});

	const migration = current
		? undefined
		: migrationScaffold(table, 'id', 'number', workspaces, { fields: declared });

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
			workspace: workspaces,
			web: withWeb,
			model: uniqueModel,
		}),
	};

	const update = {
		label: 'Request',
		segments: ['src', 'http', 'requests', ...groups, `${updateName}.ts`],
		content: renderRequest(updateName, requested, {
			partial: true,
			workspace: workspaces,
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
		workspaces,
		{
			allow,
			ownerColumn,
			model: {
				name: model.name,
				from: importPath(['src', 'policies', ...groups, `${policyName}.ts`], model.segments),
			},
		},
	);

	const controller = written;

	/** The model as a controller names it, beside what else the controller imports. */
	const inController = importedAs(model.name, ['Context', requestName, updateName]);

	/** A model may belong to itself, as a reply to a comment does: one import serves both. */
	const ownParent = nesting?.model === model.name;

	const parent = nesting && !ownParent ? importedAs(nesting.model, ['Context']) : undefined;

	const parentType = ownParent ? inController.local : parent?.local;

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

	const factory = modelFactory(
		classParts,
		'id',
		'number',
		current ? current.bookkeeping.includes('workspace_id') : workspaces,
		true,
		declared,
		current,
	);

	const seeder = modelSeeder(
		name,
		model.name,
		model.segments,
		undefined,
		declared?.filter((spec) => !current?.unwritten.includes(spec.name)),
	);

	/** A model may come with a factory and a seeder, which are its author's. */
	const supporting = [factory, seeder].filter(
		(file) => !current || !existsSync(join(process.cwd(), ...file.segments)),
	);

	const files: { label: string; segments: string[]; content: string }[] = [
		...('content' in model && migration ? [model, migration] : []),
		requestFile,
		update,
		policy,
		...supporting,
		{
			label: 'Feature test',
			segments: test,
			content: renderResourceTest({
				routes: `api.${routeName}`,
				table,
				model: { name: model.name, from: importPath(test, model.segments) },
				workspaces,
				allow,
				fields,
				parents,
				softDeletes: current?.softDeletes,
				nested: nesting && { column: nesting.column, param: nesting.param },
				web: withWeb ? webTest() : undefined,
				specifier: (file) => sourcePath(join(process.cwd(), ...test), file),
			}),
		},
		{
			label: 'Presenter',
			segments: presenter,
			content: `import { defineJsonResource${presented.dates ? ', serializeDate' : ''} } from "@getstrata/framework/http";
import type { ${model.name} } from ${importPath(presenter, model.segments)};

export const ${presenterName} = defineJsonResource<${model.name}>()({
${presented.entries}
});
`,
		},
		{
			label: 'Controller',
			segments: controller,
			content: `import type { Context } from "@getstrata/framework/routes";
import { ${inController.clause} } from ${importPath(controller, model.segments)};${
				nesting && parent
					? `\nimport type { ${parent.clause} } from ${importPath(controller, nesting.segments)};`
					: ''
			}
import type ${requestName} from ${importPath(controller, requestFile.segments)};
import type ${updateName} from ${importPath(controller, update.segments)};

export class ${controllerName} {
${
	nesting
		? `  index({ parent, page${ownerColumn ? ', user' : ''} }: Context<{ parent: ${parentType} }>) {
    return ${inController.local}.query()
      .where({ ${nesting.column}: ${nesting.key} })${owned}
      .orderBy({ id: "asc" })
      .paginate(page);
  }

  // The parent is the one in the URL, which the visitor may view: never one the body names.
  store({ parent, input${user} }: Context<{ parent: ${parentType}; input: typeof ${requestName} }>) {
    return ${inController.local}.create(${storeArguments});
  }`
		: `  index({ page${ownerColumn ? ', user' : ''} }: Context) {
    return ${inController.local}.query()${owned}.orderBy({ id: "asc" }).paginate(page);
  }

  store({ input${user} }: Context<{ input: typeof ${requestName} }>) {
    return ${inController.local}.create(${storeArguments});
  }`
}

  show({ record }: Context<{ record: ${inController.local} }>) {
    return record;
  }

  update({ record, input }: Context<{ record: ${inController.local}; input: typeof ${updateName} }>) {
    return record.update(input);
  }

  async destroy({ record }: Context<{ record: ${inController.local} }>) {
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
			record: recordName(leaf ?? ''),
			presenter: presenterName,
			presenterFrom: {
				page: unquoted(page('index'), presenter),
				component: unquoted(component, presenter),
			},
			componentFrom: unquoted(page('create'), component),
		};

		const onPages = importedAs(model.name, [
			't',
			'Context',
			'Create',
			'Edit',
			'Index',
			requestName,
		]);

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
						model: onPages.local,
						lines: [
							`import { ${onPages.clause} } from ${importPath(controller, model.segments)};`,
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

	await writeScaffoldFiles([...files, ...(pages?.files ?? [])], migration?.validate);

	for (const file of [...files, ...(pages?.files ?? [])]) {
		console.log(`Created ${file.label.toLowerCase()}: ${file.segments.join('/')}`);
	}

	console.log(
		`${policySummary(policyName, allow, workspaces)} Members may be issued API tokens for the abilities ${route}:list, :view, :create, :update and :delete.`,
	);

	// A model that exists declares its relations itself.
	if (!current) {
		printInverseRelations(model.name, model.segments, declared);
	}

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

	if (!current) {
		console.log('Review the generated schema before bun strata migrate.');
	}
}

export { run };
