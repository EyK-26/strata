import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
	makeControllerCommand,
	makeFactoryCommand,
	makeJobCommand,
	makeListenerCommand,
	makeModelCommand,
	makeModuleCommand,
	makePolicyCommand,
	makeRequestCommand,
	scaffoldCommands,
} from '../../../packages/strata-cli/src/scaffold';
import { factoryScaffold } from '../../../packages/strata-cli/src/scaffold/makeFactory';
import { writeScaffoldFile } from '../../../packages/strata-cli/src/scaffold/scaffoldFile';

import { captureConsole } from './helpers';

const original = process.cwd();

let workspace: string;

afterEach(async () => {
	process.chdir(original);

	if (workspace) {
		await rm(workspace, { recursive: true, force: true });
	}
});
async function setup() {
	workspace = await mkdtemp(join(tmpdir(), 'strata-scaffold-safety-'));
	process.chdir(workspace);
}

test('all scaffold help and malformed arguments avoid filesystem writes', async () => {
	await setup();
	for (const [name, loader] of Object.entries(scaffoldCommands)) {
		const command = await loader();

		const required = name === 'make:listener' ? ['--event', 'fixture.completed'] : [];

		await command('--help');
		await expect(Promise.resolve().then(() => command('!!!', ...required))).rejects.toThrow();
		await expect(
			Promise.resolve().then(() => command('Product', '--unknown', ...required)),
		).rejects.toThrow();
		await expect(
			Promise.resolve().then(() => command('../Product', ...required)),
		).rejects.toThrow();
		expect(await readdir(workspace)).toEqual([]);
		expect(name).toStartWith('make:');
	}
});
test('model then factory imports the generated model and preserves existing output', async () => {
	await setup();
	await makeModelCommand('Product');
	await makeFactoryCommand('Product');
	const file = Bun.file(join(workspace, 'src/db/factories/ProductFactory.ts'));

	const source = await file.text();

	expect(source).toContain('from "../../models/Product.ts"');
	expect(await Bun.file(join(workspace, 'src/models/Product.ts')).exists()).toBe(true);
	await expect(makeFactoryCommand('Product')).rejects.toThrow('already exists');
	expect(await file.text()).toBe(source);
});
test('module uses configured directory and ordinary model without pass-through service or provider', async () => {
	await setup();
	await writeFile(
		join(workspace, 'strata.config.ts'),
		'export default { modulesDirectory: "app/features" };',
	);
	await makeModuleCommand('Product');
	const files = await readdir(join(workspace, 'app/features/product'));

	expect(files).toContain('models');
	expect(files).not.toContain('table.ts');
	expect(files).not.toContain('types.ts');
	expect(
		await Bun.file(join(workspace, 'app/features/product/models/Product.ts')).text(),
	).toContain('class Product extends defineModel({');
	expect(files).not.toContain('repository.ts');
	expect(files).not.toContain('service.ts');
	expect(files).not.toContain('provider.ts');
	const index = await Bun.file(join(workspace, 'app/features/product/index.ts')).text();

	expect(index).toContain('import { createProductRoutes, policies } from "./routes.ts";');
	expect(index).toContain('  policies,');
	const routes = await Bun.file(join(workspace, 'app/features/product/routes.ts')).text();

	expect(routes).toMatch(/definePolicies\(\{\s*products: new ProductPolicy\(\)/);
	expect(routes).toMatch(/show:\s*\{\s*ability: "products:view",\s*etag: true,/);
});

test('a migration write failure rolls back the module and web views and allows retry', async () => {
	await setup();
	const db = join(workspace, 'src/db');

	const migrations = join(db, 'migrations');

	await mkdir(db, { recursive: true });
	await writeFile(migrations, 'Application-owned file\n');
	const output = captureConsole();

	try {
		await expect(makeModuleCommand('Product', '--with-web')).rejects.toThrow('not a directory');
		expect(output.logs).toEqual([]);
		expect(await readdir(workspace)).toEqual(['src']);
		expect(await readdir(join(workspace, 'src'))).toEqual(['db']);
		expect(await readFile(migrations, 'utf8')).toBe('Application-owned file\n');

		await rm(migrations);
		await mkdir(migrations);
		await writeFile(join(migrations, '29900102030405_create_legacy.ts'), '// Existing migration\n');
		await makeModuleCommand('Product', '--with-web');
		expect((await readdir(migrations)).sort()).toEqual([
			'29900102030405_create_legacy.ts',
			'29900102030406_create_products.ts',
		]);
		expect(await readFile(join(migrations, '29900102030405_create_legacy.ts'), 'utf8')).toBe(
			'// Existing migration\n',
		);
		expect(await Bun.file(join(workspace, 'src/modules/product/index.ts')).exists()).toBe(true);
		expect(await Bun.file(join(workspace, 'resources/js/Pages/Products/Index.tsx')).exists()).toBe(
			true,
		);
		expect(output.logs).toContain('Created module scaffold in: src/modules/product/');
		expect(output.logs).toContain('Created web view scaffold in: resources/js/Pages/Products/');
		expect(output.logs).toContain(
			'Created migration: src/db/migrations/29900102030406_create_products.ts',
		);
	} finally {
		output.restore();
	}
});

test.skipIf(process.platform === 'win32')(
	'a partial file write rolls back all new scaffold output',
	async () => {
		await setup();
		const helper = import.meta.resolve('../../../packages/strata-cli/src/scaffold/scaffoldFile');

		const script = `
import { writeScaffoldFiles } from ${JSON.stringify(helper)};
try {
  await writeScaffoldFiles([
    { segments: ['existing', 'first.txt'], content: 'small', label: 'First' },
    { segments: ['new', 'late.txt'], content: 'a'.repeat(4096), label: 'Late' },
  ]);
  throw new Error('Expected the size-limited write to fail');
} catch (error) {
  if (error.code !== 'EFBIG') throw error;
}
`;

		await mkdir(join(workspace, 'existing'));
		await writeFile(join(workspace, 'existing', 'app.txt'), 'Application contents');
		const child = Bun.spawnSync(
			[
				'sh',
				'-c',
				'trap "" XFSZ && ulimit -f 1 && exec "$@"',
				'sh',
				process.execPath,
				'-e',
				script,
			],
			{ cwd: workspace, stdout: 'pipe', stderr: 'pipe' },
		);

		expect({ status: child.exitCode, errors: child.stderr.toString() }).toEqual({
			status: 0,
			errors: '',
		});
		expect(await readdir(workspace)).toEqual(['existing']);
		expect(await readdir(join(workspace, 'existing'))).toEqual(['app.txt']);
		expect(await readFile(join(workspace, 'existing', 'app.txt'), 'utf8')).toBe(
			'Application contents',
		);
	},
);

test('scaffold rejects output symlinks before writing', async () => {
	await setup();
	await symlink(tmpdir(), join(workspace, 'src'));
	await expect(makeJobCommand('Product')).rejects.toThrow('symbolic link');
});

test('package registry runs scaffold commands without generated registration', async () => {
	await setup();
	const { runCli } = await import('../../../packages/strata-cli/src/runCli');

	expect(
		await runCli({
			cwd: workspace,
			argv: ['make:job', '--help'],
			skipBoot: true,
			exitProcess: false,
		}),
	).toBe(0);
	expect(await readdir(workspace)).toEqual([]);
	expect(
		await runCli({
			cwd: workspace,
			argv: ['make:model', 'Product'],
			skipBoot: true,
			exitProcess: false,
		}),
	).toBe(0);
	expect(
		await runCli({
			cwd: workspace,
			argv: ['make:factory', 'Product'],
			skipBoot: true,
			exitProcess: false,
		}),
	).toBe(0);
	expect(await Bun.file(join(workspace, 'src/db/factories/ProductFactory.ts')).text()).toContain(
		'from "../../models/Product.ts"',
	);
});

test('model, factory and module journey preserves factory and typechecks emitted sources', async () => {
	await setup();
	const repository = resolve(import.meta.dir, '../../..');

	await makeModelCommand('Product');
	await makeFactoryCommand('Product');
	const factory = join(workspace, 'src/db/factories/ProductFactory.ts');

	const before = await Bun.file(factory).text();

	await makeModuleCommand('Product', '--with-web');
	await makeListenerCommand('ProductCreated', '--event', 'products.created');
	const listener = Bun.file(join(workspace, 'src/listeners/ProductCreated.ts'));

	const originalListener = await listener.text();

	await expect(
		makeListenerCommand('ProductCreated', '--event', 'products.created'),
	).rejects.toThrow('Listener already exists');
	expect(await listener.text()).toBe(originalListener);
	expect(originalListener).toContain('defineModelListener(Product, "created"');
	await makeJobCommand('SendProductJob');
	await makeControllerCommand('ProductController');
	await makeRequestCommand('StoreProductRequest');
	await makePolicyCommand('ProductPolicy');
	expect(await Bun.file(factory).text()).toBe(before);
	const config = JSON.parse(await readFile(join(repository, 'tsconfig.json'), 'utf8'));

	for (const [alias, paths] of Object.entries(config.compilerOptions.paths)) {
		config.compilerOptions.paths[alias] = (paths as string[]).map((path) =>
			resolve(repository, path),
		);
	}

	config.compilerOptions.typeRoots = [join(repository, 'node_modules/@types')];
	config.include = ['src/**/*.ts'];
	await writeFile(join(workspace, 'tsconfig.json'), JSON.stringify(config));
	const child = Bun.spawn(
		[
			process.execPath,
			join(repository, 'node_modules/typescript/bin/tsc'),
			'--project',
			join(workspace, 'tsconfig.json'),
			'--noEmit',
		],
		{ cwd: workspace, stdout: 'pipe', stderr: 'pipe' },
	);

	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	expect({ exit, stdout, stderr }).toEqual({ exit: 0, stdout: '', stderr: '' });
}, 60_000);

test('missing factory models fail before creating files', async () => {
	await setup();
	await expect(makeFactoryCommand('Missing')).rejects.toThrow('was not found');
	expect(await readdir(workspace)).toEqual([]);
});

test('nested model factories use matching class names and stay outside module discovery', async () => {
	await setup();
	await makeModelCommand('Native/Lead', '--key-type=string');
	await makeFactoryCommand('Native/Lead');
	const source = await Bun.file(join(workspace, 'src/db/factories/Native/LeadFactory.ts')).text();

	expect(source).toContain('NativeLeadRecord');
	expect(source).toContain('from "../../../models/Native/Lead.ts"');
	expect(await Bun.file(join(workspace, 'src/modules/native-lead/factory.ts')).exists()).toBe(
		false,
	);
});

test('factory resolves configured module records and prefers standalone models', async () => {
	await setup();
	await writeFile(
		join(workspace, 'strata.config.ts'),
		'export default { modulesDirectory: "app/features" };',
	);
	await makeModuleCommand('Widget');
	await makeFactoryCommand('Widget');
	expect(await Bun.file(join(workspace, 'src/db/factories/WidgetFactory.ts')).text()).toContain(
		'from "../../../app/features/widget/models/Widget.ts"',
	);
	await makeModelCommand('Product');
	await makeModuleCommand('Product');
	await makeFactoryCommand('Product');
	expect(await Bun.file(join(workspace, 'src/db/factories/ProductFactory.ts')).text()).toContain(
		'from "../../models/Product.ts"',
	);
});

test('factory requires an authored model file before creating a scaffold', async () => {
	await setup();
	await mkdir(join(workspace, 'src/modules/widget'), { recursive: true });
	await writeFile(
		join(workspace, 'src/modules/widget/types.ts'),
		'export interface WidgetRecord { id: number; }',
	);
	await expect(makeFactoryCommand('Widget')).rejects.toThrow('Model Widget was not found');
	expect(await Bun.file(join(workspace, 'src/db/factories/WidgetFactory.ts')).exists()).toBe(false);
});

test('controller, request and policy use conventional nested names and preserve app routes', async () => {
	await setup();
	await mkdir(join(workspace, 'src/routes'), { recursive: true });
	const routes = join(workspace, 'src/routes/api.ts');

	await writeFile(routes, '// application-owned routes\n');
	await makeControllerCommand('Admin/Product');
	await makeRequestCommand('Admin/StoreProductRequest');
	await makePolicyCommand('Admin/ProductPolicy');
	const controller = join(workspace, 'src/http/controllers/Admin/ProductController.ts');

	const source = await Bun.file(controller).text();

	expect(source).toContain('class ProductController');
	expect(source).toContain('readonly index: BusinessRouteHandler = () =>');
	expect(source).not.toContain('constructor(');
	expect(source).not.toContain('_request');
	expect(
		await Bun.file(join(workspace, 'src/http/requests/Admin/StoreProductRequest.ts')).exists(),
	).toBe(true);
	expect(await Bun.file(join(workspace, 'src/policies/Admin/ProductPolicy.ts')).exists()).toBe(
		true,
	);
	await expect(makeControllerCommand('Admin/Product')).rejects.toThrow('already exists');
	expect(await Bun.file(controller).text()).toBe(source);
	expect(await Bun.file(routes).text()).toBe('// application-owned routes\n');
});

test('scaffold output is formatted, and a formatter failure names the file and writes nothing', async () => {
	const workspace = await mkdtemp(join(tmpdir(), 'strata-scaffold-format-'));

	const previous = process.cwd();

	try {
		process.chdir(workspace);
		await writeScaffoldFile(['src', 'wide.ts'], 'export const value = { a: 1, b: 2 }\n', 'Wide');
		expect(await readFile(join(workspace, 'src/wide.ts'), 'utf8')).toBe(
			'export const value = { a: 1, b: 2 };\n',
		);
		await writeScaffoldFile(['notes.txt'], 'kept   as  is', 'Notes');
		expect(await readFile(join(workspace, 'notes.txt'), 'utf8')).toBe('kept   as  is');
		await expect(
			writeScaffoldFile(['src', 'broken.ts'], 'export const value = (\n', 'Broken'),
		).rejects.toThrow('Could not format scaffold output src/broken.ts:');
		expect(existsSync(join(workspace, 'src/broken.ts'))).toBe(false);
	} finally {
		process.chdir(previous);
		await rm(workspace, { recursive: true, force: true });
	}
});

test('request generation refuses names that shadow the imported form base', async () => {
	await expect(makeRequestCommand('FormRequest')).rejects.toThrow('specific request name');
});

test('factory aliases type-name collisions and imports a colocated model via a relative path', async () => {
	await setup();
	const source = factoryScaffold(['Key'], join(workspace, 'src/db/factories/Key.ts')).content;

	expect(source).toContain('import { Key as FactoryModel } from "./Key.ts"');
	expect(source).toContain('ClassModelKey<typeof FactoryModel>');
	expect(source).toContain('FactoryModel.create({}, values)');
});
