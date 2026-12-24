import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveApp } from '@getstrata/cli';
import { isServiceDeclaration } from '@getstrata/core/contracts/services';
import { EventBus } from '@getstrata/core/events';

import { runApplicationCommand } from '../../../packages/strata-cli/src/projectCommands';
import { scaffoldCommands } from '../../../packages/strata-cli/src/scaffold';

import { captureConsole, repoRoot } from './helpers';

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
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({ extends: join(repoRoot, 'tsconfig.json') }),
		);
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
		await expect(make('test', 'Product', '--unit', '--unit')).rejects.toThrow('only once');
		await make('test', 'ProductTest');
		await make('test', '--unit', 'ProductTest');

		expect(await readFile('tests/feature/ProductTest.test.ts', 'utf8')).toContain(
			'await createTestApp(',
		);
		expect(await readFile('tests/unit/ProductTest.test.ts', 'utf8')).toContain(
			'test("ProductTest"',
		);

		await make('seeder', 'Shop/ProductSeeder');
		await expect(make('seeder', 'Shop/Product')).rejects.toThrow('overwrite refused');
		expect(await readFile('src/db/seeders/Shop/ProductSeeder.ts', 'utf8')).toContain(
			'function ProductSeeder(',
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
		expect(OrderResource({ id: 7, privateData: 'hidden' }).toResponse()).toEqual({
			data: { id: 7 },
		});
		expect(new InvalidOrderException().status).toBe(400);
		expect(ReferenceRule('ref', ' ', {})).toContain('ref');
		expect(ReferenceRule('ref', 'SKU', {})).toBeUndefined();
	});
});

test('generated observer has one explicit token and provider and command exports are usable', async () => {
	await inApp(async (root) => {
		await make('observer', 'Stock');
		await make('provider', 'Catalog');
		await make('command', 'RefreshCatalog');
		const { StockObserver, StockObserverService } = await import(
			join(root, 'src/observers/StockObserver.ts')
		);

		const { CatalogProvider, CatalogProviderToken } = await import(
			join(root, 'src/providers/CatalogProvider.ts')
		);

		const { default: RefreshCatalogCommand } = await import(
			join(root, 'src/cli/commands/RefreshCatalogCommand.ts')
		);

		expect(StockObserverService.token).toBe(StockObserver);
		expect(StockObserverService.value.created).toBeFunction();
		expect(isServiceDeclaration(CatalogProvider)).toBe(true);
		expect(CatalogProvider.token).toBe(CatalogProviderToken);
		expect(CatalogProvider.create()).toEqual({ name: 'catalog' });
		expect(RefreshCatalogCommand.name).toBe('refresh-catalog');
		expect(RefreshCatalogCommand.run).toBeFunction();
	});
});

test('the task scaffold runs with an invocation-scoped scheduler session in an RLS app', () =>
	inApp(async (root) => {
		await Bun.write(join(root, 'src/config/app.ts'), 'export default { tenancy: "rls" };');
		await make('task', 'Reports/DailyReport');

		const { registerDailyReport } = await import(join(root, 'src/schedule/Reports/DailyReport.ts'));

		const executions: unknown[] = [];

		const registration = {
			forEachTenant(expression: string, name: string, perform: (context: object) => Promise<void>) {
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

test('a generated RLS command validates workspace identity and uses the selected database', () =>
	inApp(async (root) => {
		await Bun.write(join(root, 'src/config/app.ts'), 'export default { tenancy: "rls" };');
		await make('command', 'Reports/RefreshCatalog');

		const { default: command } = await import(
			join(root, 'src/cli/commands/Reports/RefreshCatalogCommand.ts')
		);

		expect(command.arguments).toEqual([
			{ name: 'workspace-id', description: 'Workspace for this command' },
		]);
		await writeFile(join(root, 'strata.config.ts'), 'export default {application:"./app.ts"};');
		await writeFile(
			join(root, 'app.ts'),
			`
export const calls=[];
const selected={execute(query){calls.push(query)}};
const database={execute(){throw new Error('expected a selected tenant database')}};
const policy={run(connection,selection,work){
if(connection!==database)throw new Error('wrong database');
calls.push(selection);
return work(selected);
}};
export const services={};
export async function createApp(){
return {services,context:{async dispose(){calls.push('disposed')}},invoke(selection,work){calls.push(selection);return work({database,policy})}};
}
`,
		);
		const { calls, services } = await import(join(root, 'app.ts'));

		const configuration = await resolveApp(root);

		const run = (id: string) =>
			runApplicationCommand(configuration, command, {
				args: { 'workspace-id': id },
				options: { quiet: true },
			});

		for (const invalid of ['0', '1.5', '0x11', '9007199254740992']) {
			await expect(run(invalid)).rejects.toThrow('workspace-id must be a positive integer.');
			expect(calls.splice(0)).toEqual(['disposed']);
		}

		await run('17');
		expect(calls).toEqual([
			{ kind: 'command', tenant: { id: 17 } },
			{ kind: 'tenant', tenantId: 17 },
			{ text: 'SELECT 1', params: [] },
			'disposed',
		]);
		const plain = {
			description: 'Run unscoped work',
			async run({ withDatabase }) {
				await withDatabase(async (database) => database.execute({ text: 'SELECT 1', params: [] }));
			},
		} satisfies import('@getstrata/cli').ApplicationCommand;

		await expect(
			runApplicationCommand(configuration, plain, { args: {}, options: {} }),
		).rejects.toThrow('expected a selected tenant database');
		expect(calls.slice(-2)).toEqual([{ kind: 'command' }, 'disposed']);
		let given: unknown;

		await runApplicationCommand(
			configuration,
			{
				description: 'Read the services',
				run(input) {
					given = input.services;
				},
			},
			{ args: {}, options: {} },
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
		expect(localSource).toContain('defineEventListener(OrderPlaced, {');
		expect(localSource).toContain('async handle(payload, { signal })');
		expect(localSource).toContain('if (!isOrderPlacedPayload(payload))');

		const { createListener: connectReceipt } = await import(
			join(root, 'src/outbox/listeners/Shop/RetryReceipt.ts')
		);

		const { createListener: connectStock } = await import(
			join(root, 'src/outbox/listeners/ExternalStock.ts')
		);

		const ports = { signal: new AbortController().signal, database: {} };

		const received: unknown[] = [];

		const record = async (...args: unknown[]) => {
			received.push(args);
		};

		expect(() => connectReceipt()).toThrow('requires a handler');
		const linked = connectReceipt(record);

		const external = connectStock(record);

		expect(linked.event).toBe('shop.order.placed');
		await expect(linked.handle({ payload: { id: 'invalid' } }, ports)).rejects.toThrow(
			'Invalid shop.order.placed payload.',
		);
		const event = { id: 'delivery-1', payload: { id: 17 } };

		await expect(linked.handle(event, { ...ports, signal: AbortSignal.abort() })).rejects.toThrow();
		expect(received).toEqual([]);
		await expect(linked.handle(event, ports)).resolves.toBeUndefined();
		expect(received).toEqual([[event.payload, ports, event]]);
		const failed = connectReceipt(async () => {
			throw new Error('receipt unavailable');
		});

		await expect(failed.handle(event, ports)).rejects.toThrow('receipt unavailable');
		expect(external.event).toBe('external.stock');
		const stock = { payload: { sku: 'A-17' } };

		await expect(external.handle(stock, ports)).resolves.toBeUndefined();
		expect(received.at(-1)).toEqual([stock.payload, ports, stock]);
	}));

test('listener discovery reports ambiguous events and missing lifecycle models before writing', () =>
	inApp(async (root) => {
		await make('event', 'Shop/OrderPlaced');
		await make('event', 'ShopOrderPlaced');

		await expect(make('listener', 'Receipt', '--event', 'shop.order.placed')).rejects.toThrow(
			'The event "shop.order.placed" matches multiple source files: Shop/OrderPlaced.ts, ShopOrderPlaced.ts.',
		);
		await expect(make('listener', 'Receipt', '--event', 'orders.created')).rejects.toThrow(
			'Model Order was not found. Create it with make:model or make:module before make:listener.',
		);
		expect(await Bun.file(join(root, 'src/listeners/Receipt.ts')).exists()).toBe(false);
	}));

test('listener scaffolds distinguish absent discovery roots from filesystem errors', () =>
	inApp(async (root) => {
		await make('listener', 'ReadStock', '--event', 'external.stock');
		expect(await Bun.file(join(root, 'src/listeners/ReadStock.ts')).text()).toContain(
			'defineEventListener("external.stock",',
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
