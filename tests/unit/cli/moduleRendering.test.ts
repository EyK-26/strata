import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { pluralize } from '@getstrata/core/database/inflection';

import { makeModuleCommand } from '../../../packages/strata-cli/src/scaffold/makeModule';
import { renderModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderModule';
import { renderRlsModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderRlsModule';
import baselines from '../../fixtures/scaffolds/module-rendering-canonical.sha256.json';
import historical from '../../fixtures/scaffolds/module-rendering.sha256.json';

import { captureConsole } from './helpers';

for (const { profile } of baselines) {
	test(`module rendering emits class models and named application files: ${profile.name}`, async () => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-module-rendering-'));

		const previousCwd = process.cwd();

		const output = captureConsole();

		try {
			await mkdir(join(directory, 'src/models'), { recursive: true });
			await writeFile(join(directory, 'src/models/register.ts'), '// Existing model registry\n');

			if (profile.views) {
				await mkdir(join(directory, 'views'));
			}

			process.chdir(directory);
			await makeModuleCommand(...(profile.withWeb ? ['--with-web'] : []), profile.name);
			const className = profile.name
				.split(/[- _]+/)
				.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
				.join('');

			const modulePath = join(directory, 'src/modules', profile.name.replaceAll(' ', '-'));

			const model = await readFile(join(modulePath, `models/${className}.ts`), 'utf8');

			expect(model).toContain(`class ${className} extends defineModel({`);
			expect(model).not.toContain('createModel');
			for (const path of ['table.ts', 'types.ts', 'repository.ts']) {
				expect(await Bun.file(join(modulePath, path)).exists()).toBe(false);
			}

			const controller = await readFile(
				join(modulePath, `http/controllers/${className}Controller.ts`),
				'utf8',
			);

			expect(controller).toContain(`${className}.query().paginate(page)`);
			expect(controller).toContain(`${className}.create(values)`);
			expect(controller).not.toContain('database.model(');
			expect(controller).not.toContain('this.database');
			expect(controller).not.toContain('HttpKernel');
			expect(controller).toContain(`new Update${className}Request().validate(request)`);
			expect(controller).toContain(`new Store${className}Request().validate(request)`);
			expect(controller).toContain('record.delete()');
			const routes = await readFile(join(modulePath, 'routes.ts'), 'utf8');

			expect(routes).toContain(`const controller = new ${className}Controller(cachedJson);`);
			expect(routes).toContain('kernel.route(controller.index, {');
			expect(routes).toContain(`const find = (id: number) => ${className}.find(id);`);
			expect(routes).not.toContain('database.model(');
			// The map is checked against the route compiler's value types and keeps its inferred type.
			expect(routes).toContain('} satisfies AppRouteDeclarations;');
			for (const action of ['viewAny', 'create']) {
				expect(routes).toContain(
					`policy: routePolicy(policies, "${pluralize(profile.name.replaceAll(' ', '-'))}", "${action}")`,
				);
			}

			expect(routes).toMatch(/kernel\.bindModel\(\s*"id",\s*find,\s*recordPolicy\(/);
			for (const request of ['Store', 'Update']) {
				const source = await readFile(
					join(modulePath, `http/requests/${request}${className}Request.ts`),
					'utf8',
				);

				expect(source).toContain(`class ${request}${className}Request extends FormRequest.rules(`);
			}

			if (profile.withWeb) {
				const page = await readFile(
					join(directory, 'resources/js/Pages', `${className}s`, 'Index.tsx'),
					'utf8',
				);

				expect(() => new Bun.Transpiler({ loader: 'tsx' }).transformSync(page)).not.toThrow();
			}

			expect(await readFile(join(directory, 'src/models/register.ts'), 'utf8')).toBe(
				'// Existing model registry\n',
			);
		} finally {
			output.restore();
			process.chdir(previousCwd);
			await rm(directory, { recursive: true, force: true });
		}
	});
}

test('rendering produces independent in-memory manifests without writing to disk', () => {
	const options = {
		moduleSlug: 'item',
		moduleName: 'Item',
		moduleIdentifier: 'item',
		withWeb: true,
	};

	const first = renderModuleScaffold(options);

	const originalController = first.files.get('http/controllers/ItemController.ts');

	first.files.set('http/controllers/ItemController.ts', 'caller-edited');
	const next = renderModuleScaffold(options);

	expect(next.files.get('http/controllers/ItemController.ts')).toBe(originalController);
	expect(next.webFiles.has('http/controllers/ItemWebController.ts')).toBe(true);
	expect(next.viewFiles.has('Index.tsx')).toBe(true);
});

test('canonical module inventory retains the three existing profiles', () => {
	expect(baselines).toHaveLength(3);
	expect(baselines.map(({ profile }) => profile)).toEqual(historical.map(({ profile }) => profile));
});

test('emitted module declaration typechecks and carries its genuine typed policy', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-module-provider-'));

	const repository = join(import.meta.dir, '../../..');

	try {
		const rendered = renderModuleScaffold({
			moduleSlug: 'invoice',
			moduleName: 'Invoice',
			moduleIdentifier: 'invoice',
			withWeb: true,
		});

		for (const [name, source] of [...rendered.files, ...rendered.webFiles]) {
			await mkdir(dirname(join(directory, name)), { recursive: true });
			await writeFile(join(directory, name), source);
		}

		const rls = renderRlsModuleScaffold(
			{ moduleSlug: 'ticket', moduleName: 'Ticket', moduleIdentifier: 'ticket', withWeb: true },
			'0001_create_ticket',
		);

		for (const [name, source] of [...rls.files, ...rls.webFiles]) {
			await mkdir(dirname(join(directory, 'rls', name)), { recursive: true });
			await writeFile(join(directory, 'rls', name), source);
		}

		const consumer = `import module, { Invoice } from "./index";
import rlsModule from "./rls/index";
import { Ticket } from "./rls/models/Ticket";
if (rlsModule.name !== "ticket") throw new Error("Generated RLS module lost its name.");
if (module.models?.[0] !== Invoice || rlsModule.models?.[0] !== Ticket) throw new Error("Generated module lost its model.");
if (module.abilities?.admin?.length !== 5 || rlsModule.abilities?.workspace?.admin?.length !== 5) throw new Error("Generated module lost its abilities.");
import InvoicePolicy from "./policies/InvoicePolicy";
import { PolicyGate } from "@getstrata/core/auth/policy";
const gate = new PolicyGate();
const policy = module.policies?.invoices;
if (!(policy instanceof InvoicePolicy)) throw new Error("Generated module lost genuine policy construction.");
for (const [name, policy] of Object.entries(module.policies ?? {})) gate.register(name,policy);
for(const user of [null, {id: 1, role:"member"}, {id: 2, role:"admin", abilities:["*"]}]) {
 if(await gate.allows("invoices","viewAny",user)) throw new Error("Unexpected default collection grant");
 for (const action of ["create","view","update","delete"] as const) {
  if(await gate.allows("invoices",action,user,{id:5,name:"private"})) throw new Error("Unexpected default grant: "+action);
 }
}
console.log("typed generated policy registered");
`;

		await writeFile(join(directory, 'consumer.ts'), consumer);
		const config = join(directory, 'tsconfig.json');

		await writeFile(
			config,
			JSON.stringify({
				extends: join(repository, 'tsconfig.json'),
				compilerOptions: { typeRoots: [join(repository, 'node_modules/@types')] },
				include: [],
				files: [join(directory, 'consumer.ts')],
			}),
		);
		const checked = Bun.spawn(
			[join(repository, 'node_modules/.bin/tsc'), '--noEmit', '-p', config],
			{ cwd: repository, stdout: 'pipe', stderr: 'pipe' },
		);

		const [typeCode, typeOut, typeErr] = await Promise.all([
			checked.exited,
			new Response(checked.stdout).text(),
			new Response(checked.stderr).text(),
		]);

		expect({ code: typeCode, output: typeOut + typeErr }).toEqual({ code: 0, output: '' });
		const runtime = Bun.spawn(
			[
				process.execPath,
				'--tsconfig-override',
				join(repository, 'tsconfig.json'),
				join(directory, 'consumer.ts'),
			],
			{ cwd: repository, stdout: 'pipe', stderr: 'pipe' },
		);

		const [runCode, runOut, runErr] = await Promise.all([
			runtime.exited,
			new Response(runtime.stdout).text(),
			new Response(runtime.stderr).text(),
		]);

		expect({ code: runCode, error: runErr, output: runOut.trim() }).toEqual({
			code: 0,
			error: '',
			output: 'typed generated policy registered',
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('module tables use plural snake case and collections retain URL slugs', () => {
	for (const [moduleSlug, moduleName, collection] of [
		['person', 'Person', 'people'],
		['blog-post', 'BlogPost', 'blog-posts'],
		['company', 'Company', 'companies'],
		['staff-person', 'StaffPerson', 'staff-people'],
		['fish', 'Fish', 'fish'],
	] as const) {
		const options = { moduleSlug, moduleName, moduleIdentifier: 'fixture', withWeb: false };

		const ordinary = renderModuleScaffold(options);

		expect(ordinary.pluralSlug).toBe(collection);
		expect(ordinary.files.get('routes.ts')).toContain(`"/${collection}"`);
		const table = collection.replaceAll('-', '_');

		expect(ordinary.files.get(`models/${moduleName}.ts`)).toContain(`table: "${table}"`);
		expect(ordinary.files.get('index.ts')).toContain(`tableName: "${table}"`);
		expect(ordinary.files.get('index.ts')).toContain(`cacheTags: ["${collection}"]`);
		const granted = (indent: string) =>
			['list', 'view', 'create', 'update', 'delete']
				.map((action) => `\n${indent}"${collection}:${action}",`)
				.join('');

		// The module registers its model and grants its route abilities itself.
		expect(ordinary.files.get('index.ts')).toContain(`models: [${moduleName}],`);
		expect(ordinary.files.get('index.ts')).toContain(`admin: [${granted('      ')}\n    ],`);
		expect(ordinary.files.get('index.ts')).not.toContain('workspace');

		const rls = renderRlsModuleScaffold(options, '0001_fixture');

		expect(rls.files.get('routes.ts')).toContain(`"/${collection}"`);
		expect(rls.migration).toContain('.defaultRaw("app_current_tenant_id()")');
		expect(rls.files.get(`http/controllers/${moduleName}Controller.ts`)).not.toContain('tenant_id');
		expect(rls.files.get('routes.ts')).toContain('} satisfies AppRouteDeclarations;');
		expect(rls.files.get('index.ts')).toContain(`models: [${moduleName}],`);
		expect(rls.files.get('index.ts')).toContain(
			`workspace: {\n      admin: [${granted('        ')}\n      ],\n    },`,
		);
		expect(rls.files.get(`models/${moduleName}.ts`)).toContain(
			`table: "module_${moduleSlug.replaceAll('-', '_')}"`,
		);
	}
});
