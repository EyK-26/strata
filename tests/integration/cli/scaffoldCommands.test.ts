import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureDirectory } from '@getstrata/cli/scaffold';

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

describe('makeModuleCommand', () => {
	test('creates a module scaffold in a temp directory', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			const output = captureConsole();

			try {
				await makeModuleCommand('billing widget');
			} finally {
				output.restore();
			}

			const moduleDirectory = join(workspace, 'src', 'modules', 'billing-widget');

			expect(await Bun.file(join(moduleDirectory, 'index.ts')).exists()).toBe(true);
			expect(
				await Bun.file(
					join(moduleDirectory, 'http/controllers/BillingWidgetController.ts'),
				).exists(),
			).toBe(true);
			expect(
				await Bun.file(join(moduleDirectory, 'policies/BillingWidgetPolicy.ts')).exists(),
			).toBe(true);
			expect(output.logs.some((line) => line.includes('Created module scaffold in:'))).toBe(true);
			expect(output.logs).toContain('Created module scaffold in: src/modules/billing-widget/');
			expect(output.logs.some((line) => line.includes(workspace))).toBe(false);
			// The module's table comes with its migration, in the template make:model -m uses.
			const [migration, ...others] = await Array.fromAsync(
				new Bun.Glob('*_create_billing_widgets.ts').scan(join(workspace, 'src/db/migrations')),
			);

			expect(others).toEqual([]);
			expect(output.logs).toContain(`Created migration: src/db/migrations/${migration}`);
			const source = await Bun.file(join(workspace, 'src/db/migrations', migration ?? '')).text();

			expect(source).toContain('export default defineMigration({');
			expect(source).toContain(
				'    schema.create("billing_widgets", (table) => {\n      table.id();\n      table.string("name", 120);\n    });',
			);
			expect(source).toContain('schema.dropIfEmpty("billing_widgets", context);');
			expect(source).not.toContain('tenant_id');
			expect(output.logs.some((line) => line.includes('&& strata migrate'))).toBe(false);
		});
	});

	test('creates web scaffolds when --with-web is passed', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			const output = captureConsole();

			try {
				await makeModuleCommand('--with-web', 'release note');
			} finally {
				output.restore();
			}

			const moduleDirectory = join(workspace, 'src', 'modules', 'release-note');

			expect(await Bun.file(join(moduleDirectory, 'webRoutes.ts')).exists()).toBe(true);
			expect(
				await Bun.file(join(workspace, 'resources/js/Pages/ReleaseNotes/Index.tsx')).exists(),
			).toBe(true);
			expect(output.logs.some((line) => line.includes('Created web view scaffold'))).toBe(true);
		});
	});

	test('writes React pages under resources/js/Pages even when views/ exists', async () => {
		await withTempWorkspace(async (workspace) => {
			await ensureDirectory(join(workspace, 'views'));
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			const output = captureConsole();

			try {
				await makeModuleCommand('--web', 'catalog item');
			} finally {
				output.restore();
			}

			expect(
				await Bun.file(join(workspace, 'resources/js/Pages/CatalogItems/Index.tsx')).exists(),
			).toBe(true);
		});
	});

	test('preserves application-owned definition arrays and emits explicit registration guidance', async () => {
		await withTempWorkspace(async (workspace) => {
			const registerPath = join(workspace, 'src', 'models', 'register.ts');

			await ensureDirectory(join(workspace, 'src', 'models'));
			await writeFile(
				registerPath,
				`import { Note, NoteRepository } from "./Note.ts";
export const modelDefinitions = [Note];
export const repositoryDefinitions = [NoteRepository];
`,
			);
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			const output = captureConsole();

			try {
				await makeModuleCommand('invoice');
			} finally {
				output.restore();
			}

			const register = await Bun.file(registerPath).text();

			expect(register).toBe(`import { Note, NoteRepository } from "./Note.ts";
export const modelDefinitions = [Note];
export const repositoryDefinitions = [NoteRepository];
`);
			const repository = await Bun.file(
				join(workspace, 'src/modules/invoice/models/Invoice.ts'),
			).text();

			expect(repository).toContain('class Invoice extends defineModel({');
			expect(repository).not.toContain('Repository');
			expect(repository).not.toContain('registerModelClass');
			// The module registers its own model and grants its own abilities: no central edit.
			const index = await Bun.file(join(workspace, 'src/modules/invoice/index.ts')).text();

			expect(index).toContain('import { Invoice } from "./models/Invoice.ts";');
			expect(index).toContain('models: [Invoice],');
			expect(index).toContain(
				'  abilities: {\n    admin: [\n      "invoices:list",\n      "invoices:view",\n      "invoices:create",\n      "invoices:update",\n      "invoices:delete",\n    ],\n  },\n',
			);
			expect(output.logs).toContain(
				'The module registers Invoice and grants administrators invoices:list, :view, :create, :update and :delete in index.ts. Access is denied until you implement InvoicePolicy.',
			);
			expect(output.logs.join('\n')).not.toContain('register.ts');
			expect(output.logs.join('\n')).not.toContain('roleAbilities');
		});
	});

	test('requires a module name', async () => {
		const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeModuleCommand()).rejects.toThrow('make:module requires a name.');
	});

	test('rejects duplicate modules', async () => {
		await withTempWorkspace(async () => {
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			await makeModuleCommand('duplicate-module');
			await expect(makeModuleCommand('duplicate-module')).rejects.toThrow('Module already exists:');
		});
	});

	test.each([false, true])(
		'RLS app writes a tenant-owned API module and separate migration (explicit flag %s)',
		async (explicit) => {
			await withTempWorkspace(async (workspace) => {
				const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

				await ensureDirectory(join(workspace, 'src/config'));
				await writeFile(
					join(workspace, 'src/config/app.ts'),
					'export default { tenancy: "rls", frontend: "api" };',
				);
				await expect(makeModuleCommand('Ticket', '--rls', '--with-web')).rejects.toThrow(
					'requires a configured server view renderer',
				);
				const output = captureConsole();

				try {
					await makeModuleCommand('Ticket', ...(explicit ? ['--rls'] : []));
				} finally {
					output.restore();
				}

				const module = join(workspace, 'src/modules/ticket');

				const index = await Bun.file(join(module, 'index.ts')).text();

				expect(index).toContain('models: [Ticket],');
				expect(index).toContain(
					'    workspace: {\n      admin: [\n        "tickets:list",\n        "tickets:view",\n        "tickets:create",\n        "tickets:update",\n        "tickets:delete",\n      ],\n    },\n',
				);
				expect(output.logs).toContain(
					'The module registers its model and grants its abilities to workspace administrators and owners in index.ts.',
				);

				expect(await Bun.file(join(module, 'models/Ticket.ts')).text()).toContain('tenant_id');
				expect(await Bun.file(join(module, 'http/controllers/TicketController.ts')).exists()).toBe(
					true,
				);
				expect(await Bun.file(join(module, 'webRoutes.ts')).exists()).toBe(false);
				const migrations = join(workspace, 'src/db/migrations');

				const files = await Array.fromAsync(new Bun.Glob('*_create_ticket.ts').scan(migrations));

				expect(files).toHaveLength(1);
				const migration = await Bun.file(join(migrations, files[0] ?? '')).text();

				expect(migration).toContain('schema.enableTenantRls("module_ticket");');
				expect(migration).toContain('.defaultRaw("app_current_tenant_id()")');
			});
		},
	);

	test('a React RLS app can scaffold the API and workspace list page together', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			await ensureDirectory(join(workspace, 'src/config'));
			await writeFile(
				join(workspace, 'src/config/app.ts'),
				'export default { tenancy: "rls", frontend: "react" };',
			);
			await makeModuleCommand('Ticket', '--rls', '--with-web');
			const directory = join(workspace, 'src/modules/ticket');

			expect(await Bun.file(join(directory, 'index.ts')).text()).toContain(
				'createTicketWebRoutes(services.views, kernel)',
			);
			const routes = await Bun.file(join(directory, 'webRoutes.ts')).text();

			expect(routes).toContain('ability: "tickets:list"');
			expect(routes).toContain('policy: routePolicy(policies, "tickets", "viewAny")');
			expect(await Bun.file(join(workspace, 'resources/js/Pages/Tickets/Index.tsx')).exists()).toBe(
				true,
			);
		});
	});

	test('RLS mode requires an app configured for RLS before writing output', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			await expect(makeModuleCommand('Ticket', '--rls')).rejects.toThrow('PostgreSQL RLS');
			await ensureDirectory(join(workspace, 'src/config'));
			await writeFile(join(workspace, 'src/config/app.ts'), 'export default { tenancy: "none" };');
			await expect(makeModuleCommand('Ticket', '--rls')).rejects.toThrow('PostgreSQL RLS');
			expect(await Bun.file(join(workspace, 'src/modules/ticket/index.ts')).exists()).toBe(false);
		});
	});

	test('RLS mode leaves a retryable workspace when the migration cannot be written', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			await ensureDirectory(join(workspace, 'src/config'));
			await writeFile(join(workspace, 'src/config/app.ts'), 'export default { tenancy: "rls" };');
			await ensureDirectory(join(workspace, 'src/db'));
			const destination = join(workspace, 'src/db/migrations');

			await writeFile(destination, 'existing file');
			await expect(makeModuleCommand('Ticket', '--rls')).rejects.toThrow('not a directory');
			expect(await Bun.file(destination).text()).toBe('existing file');
			expect(await Bun.file(join(workspace, 'src/modules/ticket/index.ts')).exists()).toBe(false);
			await rm(destination);
			await makeModuleCommand('Ticket', '--rls');
			expect(await Bun.file(join(workspace, 'src/modules/ticket/index.ts')).exists()).toBe(true);
		});
	});

	test('rejects invalid module names', async () => {
		const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeModuleCommand('!!!')).rejects.toThrow(
			'make:module requires a valid relative name',
		);
	});
});

describe('makeMigrationCommand', () => {
	test('creates a migration file in the temp migrations directory', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeMigrationCommand } = await import('@getstrata/cli/scaffold');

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

			expect(source).toContain('from "@getstrata/core/database/migrations"');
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
		const { makeMigrationCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeMigrationCommand()).rejects.toThrow('make:migration requires a name.');
	});

	test('rejects invalid migration names', async () => {
		const { makeMigrationCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeMigrationCommand('!!!')).rejects.toThrow(
			'make:migration requires a valid relative name',
		);
	});
});

describe('makeFactoryCommand', () => {
	test('creates a factory file for an existing module', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			const { makeFactoryCommand } = await import('@getstrata/cli/scaffold');

			await makeModuleCommand('widget');

			const output = captureConsole();

			try {
				await makeFactoryCommand('WidgetFactory');
			} finally {
				output.restore();
			}

			const factoryPath = join(workspace, 'src', 'db', 'factories', 'WidgetFactory.ts');

			expect(await Bun.file(factoryPath).exists()).toBe(true);
			const factorySource = await Bun.file(factoryPath).text();

			expect(factorySource).toContain('from "@getstrata/core/database/factory"');
			expect(factorySource).toContain('definition: () => WidgetRecord');
			expect(factorySource).toContain('persist?: FactoryPersist<WidgetRecord>');
			expect(factorySource).toContain(
				'function createWidgetFactory(\n  definition: () => WidgetRecord,\n  persist?: FactoryPersist<WidgetRecord>,\n)',
			);
			expect(factorySource).toContain('createFactory({ definition, persist })');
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
		const { makeFactoryCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeFactoryCommand()).rejects.toThrow('make:factory requires a model name.');
	});
});

describe('makeJobCommand', () => {
	test('creates a job file under src/jobs', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeJobCommand } = await import('@getstrata/cli/scaffold');

			const output = captureConsole();

			try {
				await makeJobCommand('send invoice');
			} finally {
				output.restore();
			}

			const jobPath = join(workspace, 'src/jobs/SendInvoiceJob.ts');

			expect(await Bun.file(jobPath).exists()).toBe(true);
			const jobSource = await Bun.file(jobPath).text();

			expect(jobSource).toContain('from "@getstrata/core/queue"');
			expect(jobSource).toContain('static override readonly jobName = "send-invoice"');
			expect(output.logs[0]).toBe('Created job in: src/jobs/SendInvoiceJob.ts');
		});
	});

	test('requires a job name', async () => {
		const { makeJobCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeJobCommand()).rejects.toThrow('make:job requires a job name.');
	});
});

describe('makePolicyCommand', () => {
	test('creates a named policy without requiring a module', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makePolicyCommand } = await import('@getstrata/cli/scaffold');

			const output = captureConsole();

			try {
				await makePolicyCommand('InventoryPolicy');
			} finally {
				output.restore();
			}
			expect(output.logs.some((line) => line.includes('src/policies/register.ts'))).toBe(true);
			expect(
				output.logs.some((line) =>
					line.includes('routePolicy(policies, "inventories", "viewAny")'),
				),
			).toBe(true);
			expect(
				output.logs.some((line) => line.includes('recordPolicy(policies, "inventories", "view")')),
			).toBe(true);
			const path = join(workspace, 'src/policies/InventoryPolicy.ts');

			const source = await Bun.file(path).text();

			expect(source).toContain('from "@getstrata/core/auth/policy"');
			expect(source).toContain('class InventoryPolicy extends Policy');
			expect(source).not.toContain('return true;');
			expect(source).toContain('return false;');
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
assert.equal(await policy[action](user,{id:5}),false,action);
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
		const { makePolicyCommand } = await import('@getstrata/cli/scaffold');

		await expect(makePolicyCommand()).rejects.toThrow('make:policy requires a policy name.');
	});
});

describe('makeRequestCommand', () => {
	test('creates a named FormRequest without requiring a module', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeRequestCommand } = await import('@getstrata/cli/scaffold');

			await makeRequestCommand('StoreCatalogRequest');
			const path = join(workspace, 'src/http/requests/StoreCatalogRequest.ts');

			const source = await Bun.file(path).text();

			expect(source).toContain('from "@getstrata/core/http/formRequest"');
			expect(source).toContain(
				'class StoreCatalogRequest extends FormRequest<StoreCatalogRequestData>',
			);
			await expect(makeRequestCommand('StoreCatalogRequest')).rejects.toThrow('already exists');
			expect(await Bun.file(path).text()).toBe(source);
		});
	});

	test('requires a request name', async () => {
		const { makeRequestCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeRequestCommand()).rejects.toThrow('make:request requires a request name.');
	});
});

describe('makeListenerCommand', () => {
	test('creates a listener file under src/listeners', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeListenerCommand } = await import('@getstrata/cli/scaffold');

			const output = captureConsole();

			try {
				await makeListenerCommand('invoice paid', '--event', 'invoice.paid');
			} finally {
				output.restore();
			}

			const listenerPath = join(workspace, 'src/listeners/InvoicePaid.ts');

			expect(await Bun.file(listenerPath).text()).toContain(
				'export default defineEventListener("invoice.paid"',
			);
			expect(
				output.logs.some((line) => line.includes('discovers this listener for "invoice.paid"')),
			).toBe(true);
		});
	});

	test('requires a listener name', async () => {
		const { makeListenerCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeListenerCommand('--event', 'invoice.paid')).rejects.toThrow(
			'make:listener <Name> --event',
		);
	});

	test('rejects an invalid event directory before writing a listener', async () => {
		await withTempWorkspace(async (workspace) => {
			const { makeListenerCommand } = await import('@getstrata/cli/scaffold');

			await ensureDirectory(join(workspace, 'src'));
			await writeFile(join(workspace, 'src/events'), 'this path is a file');
			await expect(makeListenerCommand('InvoicePaid', '--event', 'invoice.paid')).rejects.toThrow();
			expect(await Bun.file(join(workspace, 'src/listeners/InvoicePaid.ts')).exists()).toBe(false);
		});
	});
});

test('make:model emits an executable class usable through session registration alone', async () => {
	await withTempWorkspace(async (workspace) => {
		const { makeModelCommand } =
			await import('../../../packages/strata-cli/src/scaffold/makeModel');

		await makeModelCommand('Contact', '--key-type=string');
		const path = join(workspace, 'src/models/Contact.ts');

		const source = await Bun.file(path).text();

		expect(source).toContain('class Contact extends defineModel({');
		expect(source).not.toContain('construct:');
		// Point this temporary consumer at the real source, independent of installed workspace links.
		await writeFile(
			path,
			source
				.replace('@getstrata/core/database/model', join(repoRoot, 'src/core/database/model.ts'))
				.replace('@getstrata/core/database/table', join(repoRoot, 'src/core/database/table.ts')),
		);
		const { defineModel, field } = await import('../../../src/core/database/model');

		class ContactContract extends defineModel({
			table: 'contacts',
			fields: { id: field.string() },
		}) {}

		const { Contact } = (await import(path)) as { Contact: typeof ContactContract };

		const { withBoundDatabase } = await import('../../helpers/boundRepositoryHarness');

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
		const { makeJobCommand } = await import('@getstrata/cli/scaffold');

		await makeJobCommand('SendInvoiceJob');
		const source = await Bun.file(join(workspace, 'src/jobs/SendInvoiceJob.ts')).text();

		expect(source).toContain('class SendInvoiceJob extends Job<SendInvoicePayload>');
		expect(source).toContain('jobName = "send-invoice"');
		expect(source).not.toContain('JobJob');
	});
});

test('model listeners reference existing standalone and module model classes', async () => {
	await withTempWorkspace(async (workspace) => {
		const { makeModelCommand } =
			await import('../../../packages/strata-cli/src/scaffold/makeModel');

		const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

		const { makeListenerCommand } = await import('@getstrata/cli/scaffold');

		await expect(makeListenerCommand('missing', '--event=contacts.created')).rejects.toThrow(
			'Model Contact was not found',
		);
		expect(await Bun.file(join(workspace, 'src/listeners/Missing.ts')).exists()).toBe(false);
		await expect(makeListenerCommand('NotifyCustomer')).rejects.toThrow(
			'make:listener <Name> --event',
		);
		for (const [model, table] of [
			['Category', 'categories'],
			['Status', 'status'],
			['Child', 'children'],
		] as const) {
			await makeModelCommand(model);
			await makeListenerCommand(`Watch${model}`, '--event', `${table}.created`);
			expect(await Bun.file(join(workspace, 'src/listeners', `Watch${model}.ts`)).text()).toContain(
				`defineModelListener(${model}, "created"`,
			);
		}

		await makeModelCommand('Contact');
		await makeListenerCommand('welcome', '--event', 'contacts.created');
		const source = await Bun.file(join(workspace, 'src/listeners/Welcome.ts')).text();

		expect(source).toContain('import { Contact } from "../models/Contact.ts"');
		expect(source).toContain('defineModelListener(Contact, "created"');
		expect(source).not.toContain('Repository');
		await makeModuleCommand('invoice');
		await makeListenerCommand('invoice created', '--event', 'invoices.created');
		expect(await Bun.file(join(workspace, 'src/listeners/InvoiceCreated.ts')).text()).toContain(
			'import { Invoice } from "../modules/invoice/models/Invoice.ts"',
		);
	});
});

test('module compatibility checks selected app choices before writes or boot', async () => {
	for (const choices of [
		{ views: false, tenancy: 'none' },
		{ views: true, tenancy: 'column' },
		{ views: true, tenancy: 'rls' },
	]) {
		await withTempWorkspace(async (workspace) => {
			await ensureDirectory(join(workspace, 'src/config'));
			await writeFile(
				join(workspace, 'src/config/app.ts'),
				`export default ${JSON.stringify(choices)};`,
			);
			await ensureDirectory(join(workspace, 'src/bootstrap'));
			await writeFile(
				join(workspace, 'src/bootstrap/createApp.ts'),
				'throw new Error("Must not boot while scaffolding");',
			);
			const { makeModuleCommand } = await import('@getstrata/cli/scaffold');

			if (choices.tenancy === 'rls') {
				await makeModuleCommand('Product', '--with-web');
				expect(await Bun.file(join(workspace, 'src/modules/product/index.ts')).text()).toContain(
					'workspace:',
				);
				expect(
					await Bun.file(join(workspace, 'resources/js/Pages/Products/Index.tsx')).exists(),
				).toBe(true);

				return;
			}

			await expect(makeModuleCommand('Product', '--with-web')).rejects.toThrow(
				choices.views ? 'tenancy' : 'server view renderer',
			);
			expect(await Bun.file(join(workspace, 'src/modules/product/index.ts')).exists()).toBe(false);
			expect(
				await Bun.file(join(workspace, 'resources/js/Pages/Products/Index.tsx')).exists(),
			).toBe(false);

			if (choices.tenancy !== 'none') {
				await expect(makeModuleCommand('Product')).rejects.toThrow('tenant scoping');
			}
		});
	}
});
