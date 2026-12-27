import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ESLint } from 'eslint';

import { templateMaker } from '#cli/scaffold/makeApplication';
import { makeResourceCommand } from '#cli/scaffold/makeResource';

import { scaffoldCommands } from '../../helpers/scaffoldCommands';
import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

import { captureConsole } from './helpers';

const repoRoot = join(import.meta.dir, '../../..');

test('CLI scaffolds follow the application spacing and brace rules', async () => {
	const scenarios = [
		['make:model', 'Product'],
		['make:model', 'Shop/Order', '-mfs'],
		['make:middleware', 'Trace'],
		['make:event', 'OrderPlaced'],
		['make:notification', 'OrderShipped'],
		['make:mail', 'Invoice'],
		['make:language', 'de'],
		['make:language', 'en'],
		['make:seeder', 'Product'],
		['make:provider', 'Catalog'],
		['make:command', 'RefreshCatalog'],
		['make:resource', 'Order'],
		['make:resource', 'Billing/Invoice', '--crud'],
		['make:test', 'Orders'],
		['make:test', 'Pricing', '--unit'],
		['make:rule', 'Reference'],
		['make:exception', 'Unavailable'],
		['make:observer', 'Product'],
		['make:model', 'Inventory/Stock', '--primary-key=uuid', '--key-type=string'],
		['make:controller', 'Product'],
		['make:request', 'StoreProduct'],
		['make:policy', 'Product'],
		['make:migration', 'create_products'],
		['make:job', 'ImportProduct'],
		['make:task', 'RefreshInventory'],
		['make:listener', 'DurableReceipt', '--event', 'order.placed', '--durable'],
		['make:listener', 'ProductChanged', '--event', 'products.updated'],
		['make:listener', 'ImportFinished', '--event', 'inventory.import.done'],
		['make:factory', 'Product'],
		['make:view', 'products/index'],
		['make:module', 'Warehouse'],
		['make:model', 'Depot', '-a', '--fields=name:string:unique,notes:text?'],
		[
			'make:model',
			'Parcel',
			'-a',
			'--fields=depot:belongsTo,weight:decimal,sent_at:timestamp?,due:date,seen:timestamp:unique,scan:binary?,meta:json?,extra:json,count:integer:unique,ratio:float:unique,when:date:unique,ref:uuid:index,ok:boolean,origin_depot:string?',
		],
		['make:model', 'Crate', '-mfs', '--fields', 'label:string,depot:belongsTo,parcel:belongsTo'],
		[
			'make:resource',
			'Pallet',
			'--web',
			'--fields=sku:string:unique,stacked:date?,depot:belongsTo',
		],
		['make:resource', 'Sticker', '--crud', '--fields=name:string,printed:date?'],
		['make:migration', 'add_stock_to_depots', '--fields=stock:integer,depot:belongsTo'],
		['make:migration', 'remove_stock_from_depots_table', '--fields=stock:integer'],
		['make:migration', 'create_bins_table', '--fields=code:string'],
	] as const;

	expect(new Set<string>(scenarios.map(([command]) => command))).toEqual(
		new Set(Object.keys(scaffoldCommands)),
	);

	const directory = await mkdtemp(join(tmpdir(), 'strata-scaffold-style-'));

	try {
		// Generated applications format with these settings; scaffolds must pass `format:check`.
		await writeFile(
			join(directory, '.editorconfig'),
			await readFile(join(repoRoot, 'packages/create-strata/templates/.editorconfig'), 'utf8'),
		);
		// A belongsTo field imports the application's models.
		await writeSourceTsconfig(join(directory, 'tsconfig.json'));
		const previousCwd = process.cwd();

		const output = captureConsole();

		try {
			process.chdir(directory);
			await mkdir('src/routes', { recursive: true });
			await writeFile(
				'src/routes/web.ts',
				'import { defineRoutes } from "#bootstrap/routes";\n\nexport default defineRoutes({});\n',
			);
			await writeFile(
				'src/routes/api.ts',
				'import { defineRoutes } from "#bootstrap/routes";\n\nexport default defineRoutes({});\n',
			);

			for (const [command, ...args] of scenarios) {
				const load = scaffoldCommands[command];

				if (!load) {
					throw new Error(`Unknown scaffold command: ${command}`);
				}

				const run = await load();

				await run(...args);
			}

			await mkdir('src/config', { recursive: true });
			await writeFile('src/app.ts', 'export default { auth: {}, tenancy: "rls" };\n');
			await makeResourceCommand('Ticket', '--crud');
			await makeResourceCommand(
				'Locker',
				'--crud',
				'--fields=code:string,depot:belongsTo,opened:timestamp?',
			);
		} finally {
			process.chdir(previousCwd);
			output.restore();
		}

		const eslint = new ESLint({ cwd: repoRoot, fix: false });

		const lintDiagnostics: string[] = [];

		let lintedFiles = 0;

		async function visit(relative = ''): Promise<void> {
			for (const item of await readdir(join(directory, relative), { withFileTypes: true })) {
				const path = join(relative, item.name);

				if (item.isDirectory()) {
					await visit(path);
				} else if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)) {
					const [result] = await eslint.lintText(await readFile(join(directory, path), 'utf8'), {
						filePath: join(repoRoot, 'generated-scaffold', path),
					});

					if (!result) {
						throw new Error(`ESLint returned no result for ${path}`);
					}

					lintedFiles++;

					for (const message of result.messages) {
						lintDiagnostics.push(`${path}:${message.line}:${message.column} ${message.message}`);
					}
				}
			}
		}

		await rm(join(directory, 'tsconfig.json'));
		await visit();
		expect(lintedFiles).toBeGreaterThan(0);
		expect(lintDiagnostics).toEqual([]);

		const formatCheck = Bun.spawnSync([process.execPath, 'fmt', '--check', '--no-script'], {
			cwd: directory,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect({
			exitCode: formatCheck.exitCode,
			output: `${formatCheck.stdout.toString()}${formatCheck.stderr.toString()}`.trim(),
		}).toEqual({ exitCode: 0, output: expect.not.stringContaining('need formatting') });
	} finally {
		await rm(directory, { recursive: true });
	}
}, 30_000);

test('a view collision rolls back the resource and permits retry', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'resource-conflict-'));

	const previous = process.cwd();

	const output = captureConsole();

	try {
		process.chdir(directory);
		await mkdir('resources/js/pages/tickets', { recursive: true });
		await mkdir('src/routes', { recursive: true });
		await writeFile('src/routes/web.ts', 'export default defineRoutes({});\n');
		await writeFile('src/routes/api.ts', 'export default defineRoutes({});\n');
		const view = 'resources/js/pages/tickets/index.tsx';

		await writeFile(view, 'original');
		await expect(makeResourceCommand('Ticket', '--web')).rejects.toThrow('overwrite refused');
		expect(output.logs).toEqual([]);
		expect((await readdir(directory)).sort()).toEqual(['resources', 'src']);
		expect((await readdir('src', { recursive: true })).sort()).toEqual([
			'routes',
			'routes/api.ts',
			'routes/web.ts',
		]);
		expect(await readdir('resources/js/pages/tickets')).toEqual(['index.tsx']);
		expect(await readFile(view, 'utf8')).toBe('original');
		await rm(view);
		await makeResourceCommand('Ticket', '--web');
		expect(await Bun.file('src/models/Ticket.ts').exists()).toBe(true);
		expect(await readdir('src/db/migrations')).toHaveLength(1);
	} finally {
		process.chdir(previous);
		output.restore();
		await rm(directory, { recursive: true, force: true });
	}
});

test('make:command rejects normalized built-in names before writing any files', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-command-names-'));

	const previousCwd = process.cwd();

	const output = captureConsole();

	try {
		process.chdir(directory);
		const load = scaffoldCommands['make:command'];

		if (!load) {
			throw new Error('Missing make:command');
		}

		const make = await load();

		for (const input of ['migrate', 'Migrate', 'Help', 'Dev']) {
			await expect(make(input)).rejects.toThrow(/built-in Strata command/);
		}

		expect(await readdir(directory)).toEqual([]);
		const registered = await templateMaker('make:command', {
			'admin-migrate': { description: 'Declared command', run() {} },
		})();

		await expect(registered('Admin/Migrate')).rejects.toThrow(
			'Application command "admin-migrate" already exists',
		);
		const makeTest = await templateMaker('make:test')();

		await expect(makeTest('Foo', '--unit', '--unit')).rejects.toThrow('Specify --unit only once.');
		expect(await readdir(directory)).toEqual([]);
		await make('Admin/Migrate');
		expect(await readFile('src/commands/Admin/MigrateCommand.ts', 'utf8')).toContain(
			'name: "admin-migrate"',
		);
	} finally {
		process.chdir(previousCwd);
		output.restore();
		await rm(directory, { recursive: true, force: true });
	}
});
