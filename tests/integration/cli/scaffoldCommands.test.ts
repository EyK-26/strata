import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { captureConsole, repoRoot } from '../../unit/cli/helpers';

const tempDirectories: string[] = [];

async function withTempWorkspace(run: (workspace: string) => Promise<void>): Promise<void> {
	const workspace = await realpath(await mkdtemp(join(tmpdir(), 'strata-cli-scaffold-')));

	tempDirectories.push(workspace);
	const previousCwd = process.cwd();

	process.chdir(workspace);

	try {
		await run(workspace);
	} finally {
		process.chdir(previousCwd);
	}
}

afterEach(async () => {
	process.chdir(repoRoot);

	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

/** A model an author wrote. */
async function writeModel(workspace: string, name: string, table: string): Promise<void> {
	const directory = join(workspace, 'src/models');

	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, `${name}.ts`),
		`import { defineModel, field } from "@getstrata/framework/model";

export class ${name} extends defineModel({
  table: "${table}",
  fields: { id: field.number(), name: field.string() },
}) {
  static $fillable = ["name"] as const;
}
`,
	);
}

describe('makeModuleCommand', () => {
	test('writes one file: a module with no routes, and its route names', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeModuleCommand } = await import('../../helpers/scaffoldCommands');

			const output = captureConsole();

			try {
				await makeModuleCommand('billing widget');
			} finally {
				output.restore();
			}

			expect(await Array.fromAsync(new Bun.Glob('**/*').scan(workspace))).toEqual([
				'src/modules/billing-widget/index.ts',
			]);
			expect(output.logs).toContain('Created module: src/modules/billing-widget/index.ts');
			const source = await Bun.file(join(workspace, 'src/modules/billing-widget/index.ts')).text();

			expect(source).toContain('name: "billing-widget",');
			expect(source).toContain('const routes = defineRoutes({});');
			expect(source).toContain('"api:billing-widget": typeof routes;');
		});
	});

	test('requires a module name', async () => {
		const { makeModuleCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeModuleCommand()).rejects.toThrow('make:module requires a name.');
	});

	test('keeps the module that exists', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeModuleCommand } = await import('../../helpers/scaffoldCommands');

			await makeModuleCommand('duplicate-module');
			const path = join(workspace, 'src/modules/duplicate-module/index.ts');

			await writeFile(path, '// mine');
			await expect(makeModuleCommand('duplicate-module')).rejects.toThrow('already exists');
			expect(await Bun.file(path).text()).toBe('// mine');
		});
	});

	test('rejects invalid module names', async () => {
		const { makeModuleCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeModuleCommand('!!!')).rejects.toThrow(
			'make:module requires a valid relative name',
		);
	});
});

describe('makeMigrationCommand', () => {
	test('creates a migration file in the temp migrations directory', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeMigrationCommand } = await import('../../helpers/scaffoldCommands');

			const output = captureConsole();

			try {
				await makeMigrationCommand('add widgets table');
			} finally {
				output.restore();
			}

			const migrationsRoot = join(workspace, 'src', 'db', 'migrations');

			const files = await Array.fromAsync(new Bun.Glob('*.ts').scan(migrationsRoot));

			expect(files).toHaveLength(1);
			expect(files[0]).toMatch(/_add_widgets_table\.ts$/);
			const source = await Bun.file(join(migrationsRoot, files[0] ?? '')).text();

			expect(source).toContain('from "@getstrata/framework/database"');
			expect(source).toContain('defineMigration({');
			expect(source).toMatch(/_add_widgets_table",(?:\s*)up\(_schema\) \{/);
			expect(source).toContain('down(_schema)');
			expect(source).toContain(
				'throw new Error("Implement the migration up step before applying it.")',
			);
			expect(source).toContain('"Implement the migration down step before rolling it back."');
			expect(source).not.toContain('SELECT 1');
			expect(output.logs[0]).toMatch(/^Created migration: /);
		});
	});

	test('requires a migration name', async () => {
		const { makeMigrationCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeMigrationCommand()).rejects.toThrow('make:migration requires a name.');
	});

	test('rejects invalid migration names', async () => {
		const { makeMigrationCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeMigrationCommand('!!!')).rejects.toThrow(
			'make:migration requires a valid relative name',
		);
	});
});

describe('makeFactoryCommand', () => {
	test('creates a factory file for an existing model', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeFactoryCommand } = await import('../../helpers/scaffoldCommands');

			await writeModel(workspace, 'Widget', 'widgets');

			const output = captureConsole();

			try {
				await makeFactoryCommand('WidgetFactory');
			} finally {
				output.restore();
			}

			const factoryPath = join(workspace, 'src', 'db', 'factories', 'WidgetFactory.ts');

			expect(await Bun.file(factoryPath).exists()).toBe(true);
			const factorySource = await Bun.file(factoryPath).text();

			expect(factorySource).toContain('from "@getstrata/framework/model"');
			expect(factorySource).toContain('definition: () => WidgetRecord');
			expect(factorySource).toContain('return createFactory<WidgetRecord, Widget>({');
			expect(factorySource).toContain('persist: (values) => Widget.create({}, values)');

			expect(factorySource).not.toContain('extends Factory');
			expect(factorySource).not.toContain('as WidgetRecord');
			await expect(makeFactoryCommand('widget')).rejects.toThrow(
				`Factory already exists: ${factoryPath}`,
			);
			expect(await Bun.file(factoryPath).text()).toBe(factorySource);
			expect(output.logs[0]).toBe('Created factory: src/db/factories/WidgetFactory.ts');
		});
	});

	test('requires a model name', async () => {
		const { makeFactoryCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeFactoryCommand()).rejects.toThrow('make:factory requires a model name.');
	});
});

describe('makeJobCommand', () => {
	test('creates a job file under src/jobs', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeJobCommand } = await import('../../helpers/scaffoldCommands');

			const output = captureConsole();

			try {
				await makeJobCommand('send invoice');
			} finally {
				output.restore();
			}

			const jobPath = join(workspace, 'src/jobs/SendInvoiceJob.ts');

			expect(await Bun.file(jobPath).exists()).toBe(true);
			const jobSource = await Bun.file(jobPath).text();

			expect(jobSource).toContain('from "@getstrata/framework/queue"');
			expect(jobSource).toContain('name: "send-invoice"');
			expect(output.logs[0]).toBe('Created job in: src/jobs/SendInvoiceJob.ts');
		});
	});

	test('requires a job name', async () => {
		const { makeJobCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeJobCommand()).rejects.toThrow('make:job requires a job name.');
	});
});

describe('makePolicyCommand', () => {
	test('creates a named policy without requiring a module', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makePolicyCommand } = await import('../../helpers/scaffoldCommands');

			const output = captureConsole();

			try {
				await makePolicyCommand('InventoryPolicy');
			} finally {
				output.restore();
			}
			expect(output.logs).toContain(
				'It decides for "inventories": a resource() route of that name asks it.',
			);
			expect(output.logs.some((line) => line.includes('policy: { resource: "inventories"'))).toBe(
				true,
			);

			const path = join(workspace, 'src/policies/InventoryPolicy.ts');

			const source = await Bun.file(path).text();

			expect(source).toContain('from "@getstrata/framework/auth"');
			expect(source).toContain('class InventoryPolicy extends Policy');
			expect(source).not.toContain('return true;');
			expect(source).toContain('return isGlobalAdmin(user);');
			const probe = Bun.spawn(
				[
					process.execPath,
					'--tsconfig-override',
					join(repoRoot, 'tsconfig.json'),
					'-e',
					`
import assert from "node:assert/strict";
import InventoryPolicy from ${JSON.stringify(path)};
const policy=new InventoryPolicy();
for (const user of [null, {id: 1,role:"member"}, {id: 2,role:"admin"}]){
for(const action of ["viewAny","create","view","update","delete"]){
assert.equal(await policy[action](user,{id:5}),user?.role==="admin",action);
}
}
`,
				],
				{ cwd: repoRoot, stderr: 'pipe' },
			);

			expect(await probe.exited, await new Response(probe.stderr).text()).toBe(0);
			await expect(makePolicyCommand('InventoryPolicy')).rejects.toThrow('already exists');
			expect(await Bun.file(path).text()).toBe(source);
		});
	});

	test('requires a policy name', async () => {
		const { makePolicyCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makePolicyCommand()).rejects.toThrow('make:policy requires a policy name.');
	});
});

describe('makeRequestCommand', () => {
	test('creates a named FormRequest without requiring a module', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeRequestCommand } = await import('../../helpers/scaffoldCommands');

			await makeRequestCommand('StoreCatalogRequest');
			const path = join(workspace, 'src/http/requests/StoreCatalogRequest.ts');

			const source = await Bun.file(path).text();

			expect(source).toContain('from "@getstrata/framework/validation"');
			expect(source).toContain('class StoreCatalogRequest extends FormRequest.rules(');
			await expect(makeRequestCommand('StoreCatalogRequest')).rejects.toThrow('already exists');
			expect(await Bun.file(path).text()).toBe(source);
		});
	});

	test('requires a request name', async () => {
		const { makeRequestCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeRequestCommand()).rejects.toThrow('make:request requires a request name.');
	});
});

describe('makeListenerCommand', () => {
	test('creates a listener file under src/listeners', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeListenerCommand } = await import('../../helpers/scaffoldCommands');

			const output = captureConsole();

			try {
				await makeListenerCommand('invoice paid', '--event', 'invoice.paid');
			} finally {
				output.restore();
			}

			const listenerPath = join(workspace, 'src/listeners/InvoicePaid.ts');

			expect(await Bun.file(listenerPath).text()).toMatch(
				/export default defineEventListener\(\s*"invoice\.paid"/,
			);
			expect(
				output.logs.some((line) => line.includes('discovers this listener for "invoice.paid"')),
			).toBe(true);
		});
	});

	test('requires a listener name', async () => {
		const { makeListenerCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeListenerCommand('--event', 'invoice.paid')).rejects.toThrow(
			'make:listener takes one name, --event',
		);
	});

	test('rejects an invalid event directory before writing a listener', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeListenerCommand } = await import('../../helpers/scaffoldCommands');

			await mkdir(join(workspace, 'src'), { recursive: true });
			await writeFile(join(workspace, 'src/events'), 'this path is a file');
			await expect(makeListenerCommand('InvoicePaid', '--event', 'invoice.paid')).rejects.toThrow();
			expect(await Bun.file(join(workspace, 'src/listeners/InvoicePaid.ts')).exists()).toBe(false);
		});
	});
});

test('make:model emits an executable class usable through session registration alone', async () => {
	await withTempWorkspace(async (workspace) => {
		const { makeModelCommand } = await import('#cli/scaffold/makeModel');

		await makeModelCommand('Contact', '--key-type=string');
		const path = join(workspace, 'src/models/Contact.ts');

		const source = await Bun.file(path).text();

		expect(source).toContain('class Contact extends defineModel({');
		// Point this temporary consumer at the real source, independent of installed workspace links.
		await writeFile(
			path,
			source.replace(
				'@getstrata/framework/model',
				join(repoRoot, 'packages/strata-framework/src/model.ts'),
			),
		);
		const { defineModel, field } = await import('../../../src/core/database/model');

		class ContactContract extends defineModel({
			table: 'contacts',
			fields: { id: field.string() },
		}) {}

		const { Contact } = (await import(path)) as { Contact: typeof ContactContract };

		const { withBoundDatabase } = await import('../../helpers/boundTableHarness');

		const { isolatedConnection, withIsolatedPostgres } =
			await import('../../helpers/isolatedPostgres');

		await withIsolatedPostgres(
			(database) =>
				withBoundDatabase(
					{
						definition: {
							default: 'main',
							connections: { main: isolatedConnection(database) },
							models: [Contact],
						},
					},
					async (db) => {
						await db.execute({ text: 'CREATE TABLE contacts (id TEXT PRIMARY KEY)', params: [] });
						const contact = await db.model(Contact).create({ id: 'generated' });

						expect(contact.id).toBe('generated');
						expect((await db.model(Contact).findOrFail('generated')).id).toBe('generated');
					},
				),
			'b5_scaffold',
		);
	});
});

test('job names with a Job suffix do not repeat it', async () => {
	await withTempWorkspace(async (workspace) => {
		const { makeJobCommand } = await import('../../helpers/scaffoldCommands');

		await makeJobCommand('SendInvoiceJob');
		const source = await Bun.file(join(workspace, 'src/jobs/SendInvoiceJob.ts')).text();

		expect(source).toContain('const SendInvoiceJob = defineJob(');
		expect(source).toContain('handle(payload: SendInvoicePayload');
		expect(source).toContain('name: "send-invoice"');
		expect(source).not.toContain('JobJob');
	});
});

test('model listeners reference existing model classes', async () => {
	await withTempWorkspace(async (workspace) => {
		const { makeModelCommand } = await import('#cli/scaffold/makeModel');

		const { makeListenerCommand } = await import('../../helpers/scaffoldCommands');

		await expect(makeListenerCommand('missing', '--event=contacts.created')).rejects.toThrow(
			'Model Contact was not found',
		);
		expect(await Bun.file(join(workspace, 'src/listeners/Missing.ts')).exists()).toBe(false);
		await expect(makeListenerCommand('NotifyCustomer')).rejects.toThrow(
			'make:listener takes one name, --event',
		);
		for (const [model, table] of [
			['Category', 'categories'],
			['Status', 'status'],
			['Child', 'children'],
		] as const) {
			await makeModelCommand(model);
			await makeListenerCommand(`Watch${model}`, '--event', `${table}.created`);
			expect(await Bun.file(join(workspace, 'src/listeners', `Watch${model}.ts`)).text()).toMatch(
				new RegExp(`defineModelListener\\(\\s*${model},\\s*"created"`),
			);
		}

		await makeModelCommand('Contact');
		await makeListenerCommand('welcome', '--event', 'contacts.created');
		const source = await Bun.file(join(workspace, 'src/listeners/Welcome.ts')).text();

		expect(source).toContain('import { Contact } from "../models/Contact.ts"');
		expect(source).toMatch(/defineModelListener\(\s*Contact,\s*"created"/);
		await writeModel(workspace, 'Invoice', 'invoices');
		await makeListenerCommand('invoice created', '--event', 'invoices.created');
		expect(await Bun.file(join(workspace, 'src/listeners/InvoiceCreated.ts')).text()).toContain(
			'import { Invoice } from "../models/Invoice.ts"',
		);
	});
});
