import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';

import { CORE_EXECUTION_OPERATIONS_TOKEN } from '#core/contracts/executionOperations';
import {
	CORE_EXECUTION_OWNERSHIP_TOKEN,
	type Joined,
	type OwnedBoundary,
} from '#core/contracts/executionOwnership';
import { createApplication } from '#core/runtime/application';

import {
	bounded,
	deferred,
	pending,
	rejected,
	resource,
} from '../fixtures/applicationOwnershipSupport';

function code(error: unknown, expected: string) {
	assert.equal(Reflect.get(error as object, 'code'), expected);
}

/** An acquisition that opens nothing: its failure counts even when the task catches it. */
const unopened = (task: OwnedBoundary, error: unknown) =>
	task
		.acquire({
			name: 'unopened',
			open: () => ({ ok: false, error, disposition: 'not-acquired' }),
			close: () => assert.fail('nothing was opened'),
		})
		.catch(() => {});

function failures(error: unknown, expected: unknown[]) {
	assert.ok(error instanceof AggregateError, 'several failures require a native AggregateError');
	assert.equal(error.message, 'Execution task failures.');
	assert.equal(error.cause, expected[0]);
	assert.equal(Object.isFrozen(error), true);
	assert.equal(Object.isFrozen(error.errors), true);
	assert.equal(error.errors.length, expected.length);
	expected.forEach((value, index) => {
		assert.equal(error.errors[index], value);
	});
}

for (const kind of ['operation', 'joined'] as const) {
	test(`a task started by ${kind} runs only after the call that admitted it returned`, async () => {
		const app = createApplication({ providers: [] });

		await app.start();
		try {
			await app.run(async (scope) => {
				let inline = true;

				const work = () => {
					assert.equal(inline, false);
				};

				const task =
					kind === 'operation'
						? scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN).operation(work)
						: scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN).joined(work);

				inline = false;
				await task;
			});
		} finally {
			await app.stop();
		}
	});
}

test('ignored children and later grandchildren join after the bodies that started them ended', async () => {
	const childGate = deferred();

	const grandGate = deferred();

	const grandEntered = deferred();

	const app = createApplication({ providers: [] });

	let childResult!: Promise<Joined<number>>;

	await app.start();
	const result = app.run((scope) => {
		const { joined } = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);

		childResult = joined(async () => {
			await childGate.promise;
			void joined(async () => {
				grandEntered.resolve();
				await grandGate.promise;

				return 3;
			});

			return 2;
		});

		return 1;
	});

	try {
		await pending(result);
		childGate.resolve();
		await bounded(grandEntered.promise);
		await pending(childResult);
		await pending(result);
		grandGate.resolve();
		assert.deepEqual((await childResult).body, { ok: true, value: 2 });
		assert.equal(await result, 1);
	} finally {
		childGate.resolve();
		grandGate.resolve();
		await app.stop();
	}
});

test('opaque failures are never inspected, frozen, deduplicated or flattened', async () => {
	const app = createApplication({ providers: [] });

	const opaque = new Proxy(
		{},
		{
			get() {
				assert.fail('opaque error getter inspected');
			},
			getPrototypeOf() {
				assert.fail('opaque error prototype inspected');
			},
			ownKeys() {
				assert.fail('opaque error keys inspected');
			},
			preventExtensions() {
				assert.fail('opaque error frozen');
			},
		},
	);

	const caller = new AggregateError([0], 'caller');

	await app.start();
	try {
		const opaqueResult = await app
			.run((scope) => {
				void scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN).joined((task) => unopened(task, opaque));
			})
			.then(
				() => assert.fail('opaque child failure was lost'),
				(error: unknown) => ({ error }),
			);

		assert.equal(opaqueResult.error, opaque);
		const error = await rejected(
			app.run((scope) => {
				const { joined } = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);

				void joined((task) => unopened(task, caller));
				void joined((task) => unopened(task, caller));
			}),
		);

		failures(error, [caller, caller]);
		assert.equal(Object.isFrozen(caller), false);
		assert.equal(Object.isFrozen(caller.errors), false);
		caller.errors.push(1);
		assert.deepEqual(caller.errors, [0, 1]);
	} finally {
		await app.stop();
	}
});

test('the failures of nested tasks are reported in tree order, whatever order they happened in', async () => {
	const app = createApplication({ providers: [] });

	const enter = deferred();

	const gate = deferred();

	const [rootError, a, a1, b] = ['root', 'A', 'A1', 'B'].map((name) => ({ name }));

	await app.start();
	try {
		const result = app.run(async (scope) => {
			const { joined } = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);

			const child = joined(async (task) => {
				await gate.promise;
				void joined((nested) => unopened(nested, a1));
				await unopened(task, a);
			});

			void joined(async (task) => {
				await unopened(task, b);
				enter.resolve();
			});
			await enter.promise;
			gate.resolve();
			const observed = await child;

			assert.equal(observed.strictFailed, true);
			assert.deepEqual(
				observed.strict.map(({ error }) => error),
				[a, a1],
			);
			assert.throws(() => (observed.strict as unknown[]).reverse());
			throw rootError;
		});

		failures(await rejected(result), [rootError, a, a1, b]);
		assert.equal(Object.isFrozen(a), false);
	} finally {
		gate.resolve();
		await app.stop();
	}
});

test('actual grandchild settlement holds backing flush/close beyond stop deadline after producer drain', async () => {
	const events: string[] = [];

	const entered = deferred();

	const gate = deferred();

	const drained = deferred();

	const app = createApplication({
		shutdownTimeoutMs: 20,
		providers: [
			{
				name: 'infra',
				async setup(scope) {
					await scope.acquire(
						resource('backing', events, {
							drain() {
								events.push('backing.drain');
								drained.resolve();
							},
						}),
					);
				},
			},
		],
	});

	await app.start();
	const result = app.run((scope) => {
		const { joined } = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);

		void joined(() => {
			void joined(async () => {
				entered.resolve();
				await gate.promise;
				events.push('grandchild.done');
			});
		});
		throw 0;
	});

	const failure = rejected(result);

	try {
		await bounded(entered.promise);
		const stop = app.stop();

		await bounded(drained.promise);
		assert.equal((await bounded(stop)).timedOut, true);
		await pending(result);
		await pending(app.completion);
		assert.equal(events.includes('backing.flush'), false, 'grandchild must hold backing flush');
		assert.equal(events.includes('backing.close'), false, 'grandchild must hold backing close');
		gate.resolve();
		assert.equal(await failure, 0);
		assert.equal((await bounded(app.completion)).successful, true);
		assert.ok(events.indexOf('backing.drain') < events.indexOf('grandchild.done'));
		assert.ok(events.indexOf('grandchild.done') < events.indexOf('backing.flush'));
		assert.ok(events.indexOf('backing.flush') < events.indexOf('backing.close'));
	} finally {
		gate.resolve();
		await bounded(app.completion);
	}
});

test('a running child ends normally after a cancellation, whose first reason refuses new tasks', async () => {
	const external = new AbortController();

	const gate = deferred();

	const entered = deferred();

	const app = createApplication({ providers: [] });

	let child!: Promise<Joined<number>>;

	await app.start();
	const result = app.run({ kind: 'command', signal: external.signal }, (scope) => {
		const { joined } = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);

		child = joined(async () => {
			entered.resolve();
			await gate.promise;
			assert.equal(scope.context.signal.reason, null);
			assert.equal(await rejected(joined(() => assert.fail())), null);

			return 4;
		});

		return 1;
	});

	try {
		await bounded(entered.promise);
		external.abort(null);
		const stop = app.stop();

		await pending(result);
		gate.resolve();
		assert.equal(await result, 1, 'cancelled active callback retains actual success');
		assert.deepEqual((await child).body, { ok: true, value: 4 });
		assert.equal((await bounded(stop)).successful, true);
	} finally {
		gate.resolve();
		await app.stop();
	}
});

for (const at of ['admission', 'invocation'] as const) {
	test(`task deadline refresh observes clock expiry at ${at} before timer dispatch`, async () => {
		const app = createApplication({ providers: [] });

		const realNow = Date.now;

		let now = 1000;

		let calls = 0;

		await app.start();
		try {
			Date.now = () => now;
			const result = app.run({ kind: 'command', deadlineAtMs: 2000 }, async (scope) => {
				const operations = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);

				if (at === 'admission') {
					now = 3000;
				}

				const observation = operations.operation(() => {
					calls++;
				});

				now = 3000;
				code(await rejected(observation), 'EXECUTION_DEADLINE');

				return 1;
			});

			if (at === 'admission') {
				assert.equal(await result, 1, 'rejected admission creates no phantom failure');
			} else {
				code(await rejected(result), 'EXECUTION_DEADLINE');
			}

			assert.equal(calls, 0, 'expired deadline must prevent child callback');
		} finally {
			Date.now = realNow;
			await app.stop();
		}
	});
}

test('root failure retains external listeners and deadline timer until entire tree disposes once', async () => {
	const app = createApplication({ providers: [] });

	const external = new AbortController();

	const gate = deferred();

	const entered = deferred();

	const realSet = globalThis.setTimeout;

	const realClear = globalThis.clearTimeout;

	const owned = new Set<ReturnType<typeof setTimeout>>();

	const clears = new Map<ReturnType<typeof setTimeout>, number>();

	let signal!: AbortSignal;

	await app.start();
	globalThis.setTimeout = ((
		callback: (...args: unknown[]) => void,
		delay?: number,
		...args: unknown[]
	) => {
		const timer = realSet(callback, delay, ...args);

		if (delay === 100000) {
			owned.add(timer);
		}

		return timer;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
		if (owned.has(timer)) {
			clears.set(timer, (clears.get(timer) ?? 0) + 1);
		}

		realClear(timer);
	}) as typeof clearTimeout;
	const realNow = Date.now;

	const now = realNow();

	Date.now = () => now;
	const result = app.run(
		{ kind: 'command', signal: external.signal, deadlineAtMs: now + 100000 },
		(scope) => {
			signal = scope.context.signal;
			void scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN).operation(async () => {
				entered.resolve();
				await gate.promise;
			});
			throw 0;
		},
	);

	Date.now = realNow;
	const failure = rejected(result);

	try {
		await bounded(entered.promise);
		assert.equal(owned.size, 1);
		assert.equal(clears.size, 0, 'root body failure must retain tree deadline timer');
		assert.equal(
			getEventListeners(external.signal, 'abort').length,
			1,
			'root failure must retain external subscription',
		);
		external.abort(false);
		assert.equal(signal.reason, false, 'live descendants must still receive external cancellation');
		await pending(result);
		gate.resolve();
		assert.equal(await failure, 0);
		assert.equal(getEventListeners(external.signal, 'abort').length, 0);
		for (const timer of owned) {
			assert.equal(clears.get(timer), 1, 'tree deadline timer must clear exactly once');
		}

		await app.stop();
		assert.equal(signal.reason, false);
	} finally {
		Date.now = realNow;
		gate.resolve();
		globalThis.setTimeout = realSet;
		globalThis.clearTimeout = realClear;
		for (const timer of owned) {
			realClear(timer);
		}

		await app.stop();
	}
});
