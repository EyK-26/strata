import { expect, test } from 'bun:test';

// Public-only child inputs make this exact test reusable in an archive-installed fixture.
async function observe(binary: string, code: string) {
	const cwd = process.cwd();

	const env = { ...process.env };

	const child = Bun.spawn([binary, '--eval', code], {
		cwd,
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});

	const failures: unknown[] = [];

	const timer = setTimeout(() => {
		try {
			child.kill();
		} catch (error) {
			failures.push(error);
		}
	}, 10000);

	const observation = Promise.allSettled([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	] as const);

	let results: Awaited<typeof observation>;

	try {
		results = await observation;
	} finally {
		clearTimeout(timer);
	}
	for (const result of results) {
		if (result.status === 'rejected') {
			failures.push(result.reason);
		}
	}

	if (failures.length) {
		throw new AggregateError(failures, 'Public API child observation failed');
	}

	const [terminal, output, diagnostic] = results;

	return {
		exit: terminal.status === 'fulfilled' ? terminal.value : undefined,
		stdout: output.status === 'fulfilled' ? output.value : undefined,
		stderr: diagnostic.status === 'fulfilled' ? diagnostic.value : undefined,
	};
}

test('cold public imports share only context carriers globally and keep event buses caller-owned', async () => {
	const result = await observe(
		process.execPath,
		`
 const assert=await import('node:assert/strict');
 const {AsyncLocalStorage}=await import('node:async_hooks');
 const shared=()=>Object.getOwnPropertySymbols(globalThis).filter((symbol)=>Symbol.keyFor(symbol)?.startsWith('@getstrata/'));
 assert.deepEqual(shared(),[]);
 process.env.SHUTDOWN_TIMEOUT_MS='invalid-but-no-owner-constructed';
 const core=await import('@getstrata/core');const events=await import('@getstrata/core/events');
 const runtime=await import('@getstrata/core/runtime/application');const native=await import('@getstrata/core/database/bunSql');
 // Only per-execution context carriers are shared between bundle copies; no owner is global.
 const carriers=shared();for(const symbol of carriers)assert.ok(globalThis[symbol] instanceof AsyncLocalStorage,Symbol.keyFor(symbol));
 assert.equal(core.EventBus,events.EventBus);
 assert.equal(typeof core.createDatabaseBindings,'function');assert.equal(typeof runtime.createApplication,'function');
 assert.equal(typeof core.createTransactionAcquisitionMetrics,'function');assert.equal(typeof core.createDatabaseQueryProxy,'function');
 assert.equal(typeof native.createBunSqlPool,'function');
 const bus=new events.EventBus();const other=new core.EventBus();let calls=0;
 bus.listen('orders.created',async()=>{await Promise.resolve();calls++;});
 await other.dispatch('orders.created',{});assert.equal(calls,0);
 await bus.dispatch('orders.created',{});assert.equal(calls,1);
 assert.deepEqual(shared(),carriers);console.log('public-cold-import-ok');
 `,
	);

	expect(result.exit, result.stderr).toBe(0);
	expect(result.stdout).toContain('public-cold-import-ok');
}, 15000);

test('actual Node resolves published package entries and refuses unexported internal modules', async () => {
	const node = Bun.which('node');

	if (!node) {
		throw new Error('Node is required for actual package export-map resolution proof');
	}

	const result = await observe(
		node,
		`
 const assert=require('node:assert/strict');const {createRequire}=require('node:module');
 const fromApp=createRequire(process.cwd()+'/package.json');
 for(const name of ['@getstrata/core','@getstrata/core/events','@getstrata/core/database/bunSql'])assert.equal(typeof fromApp.resolve(name),'string');
 for(const path of ['@getstrata/core/database/ormInternal','@getstrata/core/database/nativeTransactions'])assert.throws(()=>fromApp.resolve(path),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
 console.log('public-node-resolution-ok');
 `,
	);

	expect(result.exit, result.stderr).toBe(0);
	expect(result.stdout).toContain('public-node-resolution-ok');
}, 15000);
