import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runApplicationCommand } from '#cli/projectCommands';
import { resolveApp } from '#cli/resolveApp';
import { isServiceDeclaration } from '#core/contracts/services';
import { EventBus } from '#core/events/index';
import { FRAMEWORK_TEXTS } from '#core/language/catalogue';

import { writeFakeApplication } from '../../helpers/fakeApplication';
import { scaffoldCommands } from '../../helpers/scaffoldCommands';
import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

import { captureConsole } from './helpers';

async function make(kind: string, ...args: string[]) {
	const loader = scaffoldCommands[`make:${kind}`];

	if (!loader) {
		throw new Error(`Missing make:${kind}`);
	}

	const run = await loader();

	await run(...args);
}

async function inApp(check: (root: string) => Promise<void>) {
	const original = process.cwd();

	const root = await mkdtemp(join(tmpdir(), 'strata-application-makers-'));

	const output = captureConsole();

	try {
		await writeSourceTsconfig(join(root, 'tsconfig.json'));
		process.chdir(root);
		await check(root);
	} finally {
		output.restore();
		process.chdir(original);
		await rm(root, { recursive: true, force: true });
	}
}

test('feature and unit tests can share a name and explicit suffixes are preserved', async () => {
	await inApp(async () => {
		await expect(make('test', 'Product', '--unit', '--unit')).rejects.toThrow(
			'given more than once',
		);
		await make('test', 'ProductTest');
		await make('test', '--unit', 'ProductTest');

		expect(await readFile('tests/feature/ProductTest.test.ts', 'utf8')).toContain(
			'const app = useApplication();',
		);
		expect(await readFile('tests/unit/ProductTest.test.ts', 'utf8')).toContain(
			'test("ProductTest"',
		);

		await make('seeder', 'Shop/ProductSeeder');
		await expect(make('seeder', 'Shop/Product')).rejects.toThrow('overwrite refused');
		expect(await readFile('src/db/seeders/Shop/ProductSeeder.ts', 'utf8')).toContain(
			'export default async function ProductSeeder(',
		);
	});
});

test('generated event dispatches to the selected bus and generated messages need no transport', async () => {
	await inApp(async (root) => {
		await make('event', 'Shop/OrderPlaced');
		await make('mail', 'Receipt');
		await make('notification', 'Receipt');

		const { OrderPlaced, dispatchOrderPlaced, publishOrderPlaced, isOrderPlacedPayload } =
			await import(join(root, 'src/events/Shop/OrderPlaced.ts'));

		const { ReceiptMail } = await import(join(root, 'src/mail/ReceiptMail.ts'));

		const { ReceiptNotification } = await import(
			join(root, 'src/notifications/ReceiptNotification.ts')
		);

		const events = new EventBus();

		const received: unknown[] = [];

		events.listen(OrderPlaced, (payload) => {
			received.push(payload);
		});
		expect(OrderPlaced).toBe('shop.order.placed');
		expect(isOrderPlacedPayload({ id: 7 })).toBe(true);
		expect(isOrderPlacedPayload({ id: '7' })).toBe(false);
		await dispatchOrderPlaced(events, { id: 7 });
		const transaction = {};

		const outbox = { publish: (...args: unknown[]) => args };

		expect(publishOrderPlaced(outbox, transaction, { id: 7 })).toEqual([
			transaction,
			OrderPlaced,
			{ id: 7 },
		]);
		expect(received).toEqual([{ id: 7 }]);

		const receipt = ReceiptMail('a@example.com', 'Catalog');

		expect(receipt.html).toContain('Sent by Catalog');
		expect(receipt.to).toBe('a@example.com');
		const notice = new ReceiptNotification('Order', 'Paid');

		expect(notice.via()).toEqual(['mail']);
		expect(notice.toMail()).toEqual({ subject: 'Order', body: 'Paid' });
	});
});

test('generated HTTP components preserve the response and expose only selected fields', async () => {
	await inApp(async (root) => {
		await make('middleware', 'TraceMiddleware');
		await make('resource', 'Order');
		await make('exception', 'InvalidOrder');
		await make('rule', 'Reference');

		const { TraceMiddleware } = await import(join(root, 'src/http/middleware/TraceMiddleware.ts'));

		const { OrderResource } = await import(join(root, 'src/http/resources/OrderResource.ts'));

		const { InvalidOrderException } = await import(
			join(root, 'src/exceptions/InvalidOrderException.ts')
		);

		const { ReferenceRule } = await import(join(root, 'src/rules/ReferenceRule.ts'));

		const response = new Response('ok');

		expect(await TraceMiddleware(new Request('https://example.com'), async () => response)).toBe(
			response,
		);
		expect(OrderResource({ id: 7, privateData: 'hidden' })).toEqual({ id: 7 });
		expect(new InvalidOrderException().status).toBe(400);
		expect(ReferenceRule(' ', 'ref', {})).toContain('ref');
		expect(ReferenceRule('SKU', 'ref', {})).toBeUndefined();
	});
});

test('generated observer, provider and command exports are usable', async () => {
	await inApp(async (root) => {
		await expect(make('observer', 'Stock')).rejects.toThrow(
			'Model Stock was not found. Create it with make:model before make:observer.',
		);
		await make('model', 'Stock');
		await make('observer', 'StockObserver');
		await make('provider', 'Catalog');
		await make('command', 'RefreshCatalog');
		const { default: StockObserver } = await import(join(root, 'src/observers/StockObserver.ts'));

		const { default: CatalogProvider, CatalogProviderToken } = await import(
			join(root, 'src/providers/CatalogProvider.ts')
		);

		const { default: RefreshCatalogCommand } = await import(
			join(root, 'src/commands/RefreshCatalogCommand.ts')
		);

		expect(StockObserver.services).toHaveLength(1);
		expect(StockObserver.modelEffects).toHaveLength(1);
		expect(isServiceDeclaration(CatalogProvider)).toBe(true);
		expect(CatalogProvider.token).toBe(CatalogProviderToken);
		expect(CatalogProvider.create()).toEqual({ name: 'catalog' });
		expect(RefreshCatalogCommand.name).toBe('refresh-catalog');
		expect(RefreshCatalogCommand.run).toBeFunction();
	});
});

test('the task scaffold runs with an invocation-scoped scheduler session in an app with workspaces', () =>
	inApp(async (root) => {
		await Bun.write(join(root, 'src/app.ts'), 'export default { workspaces: true };');
		await make('task', 'Reports/DailyReport');

		const { registerDailyReport } = await import(join(root, 'src/schedule/Reports/DailyReport.ts'));

		const executions: unknown[] = [];

		const registration = {
			forEachWorkspace(
				expression: string,
				name: string,
				perform: (context: object) => Promise<void>,
			) {
				executions.push([expression, name]);

				return perform({
					signal: new AbortController().signal,
					database: {
						async execute(query: unknown) {
							executions.push(query);
						},
					},
				});
			},
		};

		await registerDailyReport(registration);
		expect(executions).toEqual([
			['@daily', 'reports-daily-report'],
			{ text: 'SELECT 1', params: [] },
		]);
	}));

test('a generated command with workspaces validates workspace identity and uses the selected database', () =>
	inApp(async (root) => {
		await writeFile(
			join(root, 'app.ts'),
			`
import { createCommandScope } from ${JSON.stringify(join(import.meta.dir, '../../../src/bootstrap/commandScope.ts'))};
export const calls=[];
const selected={execute(query){calls.push(query)}};
const database={execute(){throw new Error('expected a selected workspace database')}};
const policy={run(connection,selection,work){
if(connection!==database)throw new Error('wrong database');
calls.push(selection);
return work(selected);
}};
export const services={};
export async function boot(){
const invoke=(selection,work)=>{calls.push(selection);return work({database,policy})};
const operations=async(_selection,work)=>work({database:{execute:async()=>[{id:3,slug:'fixture'}]}});
const commandScope=createCommandScope({environment:{},invoke,operations,resolveWorkspace:async(id)=>({id,slug:'fixture'})});
return {services,commandScope,context:{async dispose(){calls.push('disposed')}},invoke};
}
`,
		);
		// Before anything is imported from this root: Bun reads its tsconfig once.
		await writeFakeApplication(root, 'app.ts', 'workspaces: true');
		await make('command', 'Reports/RefreshCatalog');

		const { default: command } = await import(
			join(root, 'src/commands/Reports/RefreshCatalogCommand.ts')
		);

		expect(command.arguments).toEqual([
			{ name: 'workspace-id', description: 'Workspace for this command' },
		]);
		const { calls, services } = await import(join(root, 'app.ts'));

		const configuration = await resolveApp(root);

		const run = (id: string) =>
			runApplicationCommand(configuration, command, {
				args: { 'workspace-id': id },
				options: { quiet: true },
				environment: {},
			});

		for (const invalid of ['0', '1.5', '0x11', '9007199254740992']) {
			await expect(run(invalid)).rejects.toThrow('workspace-id must be a positive integer.');
			expect(calls.splice(0)).toEqual(['disposed']);
		}

		await run('17');
		expect(calls).toEqual([
			{ kind: 'command', workspace: { id: 17 } },
			{ kind: 'workspace', workspaceId: 17 },
			{ text: 'SELECT 1', params: [] },
			'disposed',
		]);
		const plain = {
			description: 'Run unscoped work',
			async run({ withDatabase }) {
				await withDatabase(async (database) => database.execute({ text: 'SELECT 1', params: [] }));
			},
		} satisfies import('#cli/types').ApplicationCommand;

		await expect(
			runApplicationCommand(configuration, plain, { args: {}, options: {}, environment: {} }),
			// The stand-in is no session, so models cannot be scoped to it; no workspace is selected.
		).rejects.toThrow('Database transaction scope is not active.');
		expect(calls.slice(-2)).toEqual([{ kind: 'command' }, 'disposed']);
		calls.splice(0);
		await runApplicationCommand(
			configuration,
			{
				description: 'Visit every workspace',
				async run({ forEachWorkspace }) {
					await forEachWorkspace(() => {});
				},
			},
			{ args: {}, options: {}, environment: {} },
		);
		expect(calls).toContainEqual({ kind: 'workspace', workspaceId: 3 });
		let given: unknown;

		await runApplicationCommand(
			configuration,
			{
				description: 'Read the services',
				run(input) {
					given = input.services;
				},
			},
			{ args: {}, options: {}, environment: {} },
		);
		expect(given).toBe(services);
	}));

test('generated jobs require a worker context and respect cancellation before work', () =>
	inApp(async (root) => {
		await expect(make('job', 'Job')).rejects.toThrow('make:job requires a specific job name');
		await expect(readdir('src/jobs')).rejects.toMatchObject({ code: 'ENOENT' });
		await make('job', 'SendReceipt');

		const { default: SendReceipt } = await import(join(root, 'src/jobs/SendReceiptJob.ts'));

		const job = new SendReceipt();

		const data = { id: 17 };

		expect(SendReceipt.jobName).toBe('send-receipt');
		await expect(job.handle(data)).rejects.toThrow();
		await expect(
			job.handle(data, { signal: AbortSignal.abort(new Error('Stopped')) }),
		).rejects.toThrow('Stopped');
		await expect(
			job.handle(data, { signal: new AbortController().signal }),
		).resolves.toBeUndefined();
	}));

test('generated event listeners bind the declared event and validate its payload', () =>
	inApp(async (root) => {
		await make('event', 'Shop/OrderPlaced');
		await make('listener', 'Shop/SendReceipt', '--event', 'shop.order.placed');
		await make('listener', 'Shop/RetryReceipt', '--event', 'shop.order.placed', '--durable');
		await make('listener', 'ExternalStock', '--event', 'external.stock', '--durable');

		const localFile = join(root, 'src/listeners/Shop/SendReceipt.ts');

		const localSource = await Bun.file(localFile).text();

		expect(localSource).toContain('from "../../events/Shop/OrderPlaced.ts";');
		expect(localSource).toContain(
			'defineEventListener(OrderPlaced, async (payload, { signal }) => {',
		);
		expect(localSource).toContain('if (!isOrderPlacedPayload(payload))');

		const { default: linked } = await import(join(root, 'src/listeners/Shop/RetryReceipt.ts'));

		const { default: external } = await import(join(root, 'src/listeners/ExternalStock.ts'));

		expect(linked).toMatchObject({ name: 'shop-retry-receipt', event: 'shop.order.placed' });
		expect(external).toMatchObject({ name: 'external-stock', event: 'external.stock' });
		const ports = { signal: new AbortController().signal, database: {} };

		await expect(linked.handle({ payload: { id: 'invalid' } }, ports)).rejects.toThrow(
			'Invalid shop.order.placed payload.',
		);
		const event = { id: 'delivery-1', payload: { id: 17 } };

		await expect(linked.handle(event, { ...ports, signal: AbortSignal.abort() })).rejects.toThrow(
			'aborted',
		);
		// Until the effect is written, a delivery fails and is retried.
		await expect(linked.handle(event, ports)).rejects.toThrow(
			'Listener shop-retry-receipt is not implemented.',
		);
		await expect(external.handle({ payload: {} }, ports)).rejects.toThrow(
			'Listener external-stock is not implemented.',
		);
	}));

test('listener discovery reports ambiguous events and missing lifecycle models before writing', () =>
	inApp(async (root) => {
		await make('event', 'Shop/OrderPlaced');
		await make('event', 'ShopOrderPlaced');

		await expect(make('listener', 'Receipt', '--event', 'shop.order.placed')).rejects.toThrow(
			'The event "shop.order.placed" matches multiple source files: Shop/OrderPlaced.ts, ShopOrderPlaced.ts.',
		);
		await expect(make('listener', 'Receipt', '--event', 'orders.created')).rejects.toThrow(
			'Model Order was not found. Create it with make:model before make:listener.',
		);
		expect(await Bun.file(join(root, 'src/listeners/Receipt.ts')).exists()).toBe(false);
	}));

test('listener scaffolds distinguish absent discovery roots from filesystem errors', () =>
	inApp(async (root) => {
		await make('listener', 'ReadStock', '--event', 'external.stock');
		expect(await Bun.file(join(root, 'src/listeners/ReadStock.ts')).text()).toMatch(
			/defineEventListener\(\s*"external\.stock",/,
		);

		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(join(root, 'src/events'), 'not a directory');
		await expect(
			make('listener', 'MissingStock', '--event', 'external.stock'),
		).rejects.toMatchObject({
			code: 'ENOTDIR',
			path: join(root, 'src/events'),
		});
		expect(await Bun.file(join(root, 'src/listeners/MissingStock.ts')).exists()).toBe(false);
	}));

test('the CRUD generators refuse an application without accounts, naming defineAuth', () =>
	inApp(async (root) => {
		await writeFile(join(root, 'app.ts'), 'export {};');
		await writeFakeApplication(root, 'app.ts');

		for (const [kind, ...args] of [['resource', 'Order', '--crud']] as const) {
			await expect(make(kind, ...args)).rejects.toThrow(
				'give defineApplication an "auth" made by defineAuth first.',
			);
		}
	}));

test('a language file holds every framework text, ready to translate', async () => {
	await inApp(async (root) => {
		await make('language', 'pt-br');

		const { default: messages } = await import(join(root, 'src/lang/pt-BR.ts'));

		expect(Object.keys(messages)).toEqual([...FRAMEWORK_TEXTS]);
		expect(Object.values(messages)).toEqual([...FRAMEWORK_TEXTS]);

		const source = await readFile('src/lang/pt-BR.ts', 'utf8');

		expect(source).toContain('import type { Messages } from');
		expect(source).toEndWith('} satisfies Messages;\n');

		await writeFile('src/lang/pt-BR.ts', '// translated\n');
		await expect(make('language', 'pt-BR')).rejects.toThrow('overwrite refused');
		expect(await readFile('src/lang/pt-BR.ts', 'utf8')).toBe('// translated\n');
	});
});

test('the English file starts empty, and no file is made for what a start would refuse', async () => {
	await inApp(async (root) => {
		await make('language', 'EN');

		const source = await readFile('src/lang/en.ts', 'utf8');

		expect(source).toContain('satisfies Partial<Messages>;');
		expect((await import(join(root, 'src/lang/en.ts'))).default).toEqual({});

		for (const tag of ['cz', 'pt_BR', 'german']) {
			await expect(make('language', tag)).rejects.toThrow('is no language tag');
		}

		await expect(make('language')).rejects.toThrow('requires <tag>');
		await expect(make('language', '../de')).rejects.toThrow('is no language tag');
		expect(await readdir('src/lang')).toEqual(['en.ts']);
	});
});
