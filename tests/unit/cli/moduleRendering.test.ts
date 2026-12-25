import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { pluralize } from '@getstrata/core/database/inflection';

import { makeModuleCommand } from '../../../packages/strata-cli/src/scaffold/makeModule';
import { renderModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderModule';
import { renderRlsModuleScaffold } from '../../../packages/strata-cli/src/scaffold/renderRlsModule';
import baselines from '../../fixtures/scaffolds/module-rendering-canonical.sha256.json';

import { captureConsole } from './helpers';

for (const { profile } of baselines) {
	test(`module rendering emits class models and named application files: ${profile.name}`, async () => {
		const directory = await mkdtemp(join(tmpdir(), 'strata-module-rendering-'));

		const previousCwd = process.cwd();

		const output = captureConsole();

		try {
			await mkdir(join(directory, 'src/models'), { recursive: true });

			if (profile.views) {
				await mkdir(join(directory, 'views'));
			}

			process.chdir(directory);
			await makeModuleCommand(...(profile.withWeb ? ['--web'] : []), profile.name);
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
			expect(controller).toContain(`${className}.create(input)`);
			expect(controller).toContain('record.delete()');
			const routes = await readFile(join(modulePath, 'routes.ts'), 'utf8');

			const collection = pluralize(profile.name.replaceAll(' ', '-'));

			expect(routes).toContain(`resource("/${collection}", ${className}Controller, {`);
			expect(routes).toContain(`model: ${className},`);
			expect(routes).toMatch(/show: \{ etag: true \}/);
			expect(routes).not.toContain('requireIfMatch');

			for (const request of ['Store', 'Update']) {
				const source = await readFile(
					join(modulePath, `http/requests/${request}${className}Request.ts`),
					'utf8',
				);

				expect(source).toContain(`class ${request}${className}Request extends FormRequest.rules(`);
			}

			if (profile.withWeb) {
				const page = await readFile(
					join(directory, 'resources/js/pages', collection, 'index.tsx'),
					'utf8',
				);

				expect(() => new Bun.Transpiler({ loader: 'tsx' }).transformSync(page)).not.toThrow();
			}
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
	expect(next.viewFiles.has('index.tsx')).toBe(true);
});

test('canonical module inventory retains the three existing profiles', () => {
	expect(baselines).toHaveLength(3);
});

test('emitted module declaration typechecks and carries its genuine typed policy', async () => {
	const repository = join(import.meta.dir, '../../..');

	// Beside the React fixtures, so that the pages resolve React.
	const directory = await mkdtemp(join(repository, 'tests/fixtures/reactPages-'));

	try {
		const rendered = renderModuleScaffold({
			moduleSlug: 'request',
			moduleName: 'Request',
			moduleIdentifier: 'request',
			withWeb: true,
		});

		const write = async (under: string, files: Iterable<[string, string]>) => {
			for (const [name, source] of files) {
				await mkdir(dirname(join(directory, under, name)), { recursive: true });
				await writeFile(join(directory, under, name), source);
			}
		};

		await write('src/modules/request', [...rendered.files, ...rendered.webFiles]);
		await write('resources/js/pages/requests', rendered.viewFiles);

		const rls = renderRlsModuleScaffold(
			{
				moduleSlug: 'http-kernel',
				moduleName: 'HttpKernel',
				moduleIdentifier: 'httpKernel',
				withWeb: true,
			},
			'0001_create_http_kernel',
		);

		await write('src/modules/http-kernel', [...rls.files, ...rls.webFiles]);
		await write('resources/js/pages/http-kernels', rls.viewFiles);

		const consumer = `import module from "./src/modules/request/index";
import rlsModule from "./src/modules/http-kernel/index";
import { Request } from "./src/modules/request/models/Request";
import { HttpKernel } from "./src/modules/http-kernel/models/HttpKernel";
if (!module.routes || !module.webRoutes || !rlsModule.routes || !rlsModule.webRoutes) throw new Error("Generated module lost its routes.");
if (rlsModule.name !== "http-kernel") throw new Error("Generated RLS module lost its name.");
if (module.models?.[0] !== Request || rlsModule.models?.[0] !== HttpKernel) throw new Error("Generated module lost its model.");
if (module.abilities?.member?.length !== 5 || rlsModule.abilities?.member?.length !== 5) throw new Error("Generated module lost its abilities.");
import RequestPolicy from "./src/modules/request/policies/RequestPolicy";
import { PolicyGate } from "@getstrata/core/auth/policy";
const gate = new PolicyGate();
if (module.policies?.[0] !== RequestPolicy) throw new Error("Generated module lost its policy class.");
gate.register("requests", new RequestPolicy());
for(const user of [null, {id: 1, role:"member"}]) {
 if(await gate.allows("requests","viewAny",user)) throw new Error("Unexpected default collection grant");
 for (const action of ["create","view","update","delete"] as const) {
  if(await gate.allows("requests",action,user,{id:5,name:"private"})) throw new Error("Unexpected default grant: "+action);
 }
}
if(!(await gate.allows("requests","create",{id: 2, role:"admin"}))) throw new Error("Administrators are refused");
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
		expect(ordinary.files.get('routes.ts')).toContain(`resource("/${collection}"`);
		const table = collection.replaceAll('-', '_');

		expect(ordinary.files.get(`models/${moduleName}.ts`)).toContain(`table: "${table}"`);
		expect(ordinary.files.get('index.ts')).toContain(`tableName: "${table}"`);
		expect(ordinary.files.get('index.ts')).toContain(`cacheTags: ["${collection}"]`);
		const granted = `abilities: { member: resourceAbilities("${collection}") },`;

		// The module registers its model and grants its token abilities itself.
		expect(ordinary.files.get('index.ts')).toContain(`models: [${moduleName}],`);
		expect(ordinary.files.get('index.ts')).toContain(granted);
		expect(ordinary.files.get('index.ts')).not.toContain('workspace');

		const rls = renderRlsModuleScaffold(options, '0001_fixture');

		expect(rls.files.get('routes.ts')).toContain(`resource("/${collection}"`);
		expect(rls.migration).toContain('.defaultRaw("app_current_tenant_id()")');
		expect(rls.files.get(`http/controllers/${moduleName}Controller.ts`)).not.toContain('tenant_id');
		expect(rls.files.get('routes.ts')).toContain('defineRoutes({');
		expect(rls.files.get('index.ts')).toContain(`models: [${moduleName}],`);
		expect(rls.files.get('index.ts')).toContain(granted);
		expect(rls.files.get(`models/${moduleName}.ts`)).toContain(
			`table: "module_${moduleSlug.replaceAll('-', '_')}"`,
		);
	}
});

test('a model named like a type the module imports is imported under another name', () => {
	for (const name of ['Context', 'AppModule']) {
		const rendered = renderModuleScaffold({
			moduleSlug: name.toLowerCase(),
			moduleName: name,
			moduleIdentifier: name.toLowerCase(),
			withWeb: false,
		});

		expect([...rendered.files.values()].join('\n')).toContain(`${name} as ModuleModel`);
	}
});
