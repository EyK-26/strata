import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EventBus } from '@getstrata/core/events';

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

		const { OrderPlaced, dispatchOrderPlaced, isOrderPlacedPayload } = await import(
			join(root, 'src/events/Shop/OrderPlaced.ts')
		);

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

		const { CatalogProvider } = await import(join(root, 'src/providers/CatalogProvider.ts'));

		const { default: RefreshCatalogCommand } = await import(
			join(root, 'src/cli/commands/RefreshCatalogCommand.ts')
		);

		expect(StockObserverService.token).toBe(StockObserver);
		expect(StockObserverService.value.created).toBeFunction();
		expect(CatalogProvider.name).toBe('catalog');
		expect(CatalogProvider.services).toEqual([]);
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
