import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { CORE_EXECUTION_OPERATIONS_TOKEN } from '#core/contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '#core/contracts/executionOwnership';
import { executionService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { createApplication } from '#core/runtime/application';

import { bounded, deferred, pending, rejected } from '../fixtures/applicationOwnershipSupport';

test('normal stop closes new admission but admitted requests and their joined children drain', async () => {
	const entered = deferred();

	const release = deferred();

	let producerSignal: AbortSignal | undefined;

	const app = createApplication({
		providers: [
			{
				name: 'producer',
				setup(scope) {
					producerSignal = scope.signal;
				},
			},
		],
	});

	await app.start();
	const work = app.run({ kind: 'request' }, async (scope) => {
		entered.resolve();
		await release.promise;
		assert.equal(
			scope.context.signal.aborted,
			false,
			'normal producer stop must not cancel admitted bookkeeping',
		);

		return scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN).operation(() => 42);
	});

	void work.catch(() => {});
	try {
		await entered.promise;
		const stop = app.stop();

		assert.equal(
			producerSignal?.aborted,
			true,
			'producer/setup signal must still stop admission immediately',
		);
		assert.equal(app.state.phase, 'stopping');
		const admissionError = await rejected(app.run(() => assert.fail('new root admitted')));

		assert.ok(admissionError instanceof Error);
		assert.equal(Reflect.get(admissionError, 'code'), 'APPLICATION_NOT_READY');
		await pending(stop);
		release.resolve();
		assert.equal(await bounded(work, 'admitted drain'), 42);
		assert.equal((await bounded(stop, 'normal shutdown')).successful, true);
	} finally {
		release.resolve();
		await work.catch(() => {});
		await app.stop();
	}
});

test('a request that runs while the application stops may start work the stop then waits for', async () => {
	const entered = deferred();

	const stopping = deferred();

	const started = deferred();

	const release = deferred();

	const app = createApplication({ providers: [] });

	await app.start();
	let following: Promise<number> | undefined;

	const work = app.run({ kind: 'request' }, async () => {
		entered.resolve();
		await stopping.promise;
		// Work that nothing waits for is new work, which a stop refuses.
		const unheld = await rejected(app.run(() => 0));

		assert.equal(Reflect.get(unheld as Error, 'code'), 'APPLICATION_NOT_READY');
		following = app.run(
			{ kind: 'command' },
			async (scope) => {
				started.resolve();
				await release.promise;
				assert.equal(scope.context.signal.aborted, false);

				return 42;
			},
			{ drainOnStop: true },
		);
	});

	await entered.promise;
	const stop = app.stop();

	try {
		stopping.resolve();
		await bounded(work, 'request');
		await bounded(started.promise, 'following work');
		await pending(stop);
		release.resolve();
		assert.equal(await following, 42);
		assert.equal((await bounded(stop, 'normal shutdown')).successful, true);
	} finally {
		release.resolve();
		await stop;
	}
});

test('a worker that the stop waits for gets no new work, so its loop ends', async () => {
	const entered = deferred();

	const stopping = deferred();

	const app = createApplication({ providers: [] });

	await app.start();
	const worker = app.run(
		{ kind: 'command' },
		async () => {
			entered.resolve();
			await stopping.promise;
			const next = await rejected(app.run({ kind: 'command' }, () => 0, { drainOnStop: true }));

			assert.equal(Reflect.get(next as Error, 'code'), 'APPLICATION_NOT_READY');
		},
		{ drainOnStop: true },
	);

	await entered.promise;
	const stop = app.stop();

	stopping.resolve();
	await bounded(worker, 'worker');
	assert.equal((await bounded(stop, 'normal shutdown')).successful, true);
});

test('stop before the actual body still cancels an unfinished execution initializer', async () => {
	const entered = deferred();

	const release = deferred();

	let bodies = 0;

	const Token = createServiceToken<number>('drain.initializer');

	const app = createApplication({
		providers: [],
		services: [
			executionService(Token, {
				dependencies: [],
				create: async () => {
					entered.resolve();
					await release.promise;

					return 1;
				},
			}),
		],
	});

	await app.start();
	const work = app.run(() => {
		bodies++;
	});

	void work.catch(() => {});
	try {
		await entered.promise;
		const stop = app.stop();

		release.resolve();
		const error = await rejected(work);

		assert.ok(error instanceof Error);
		assert.equal(Reflect.get(error, 'code'), 'APPLICATION_START_CANCELLED');
		assert.equal(bodies, 0);
		assert.equal((await bounded(stop, 'initializer shutdown')).successful, true);
	} finally {
		release.resolve();
		await work.catch(() => {});
		await app.stop();
	}
});

test('the hard cleanup deadline still cancels an admitted execution', async () => {
	const entered = deferred();

	const release = deferred();

	let signal: AbortSignal | undefined;

	const app = createApplication({ providers: [], shutdownTimeoutMs: 50 });

	await app.start();
	const work = app.run({ kind: 'request' }, async (scope) => {
		signal = scope.context.signal;
		entered.resolve();
		await release.promise;
	});

	void work.catch(() => {});
	try {
		await entered.promise;
		const stop = await bounded(app.stop(), 'hard deadline');

		assert.equal(stop.timedOut, true);
		assert.equal(stop.successful, false);
		assert.equal(signal?.aborted, true);
		assert.ok(signal);
		assert.equal(Reflect.get(signal.reason, 'code'), 'APPLICATION_CLEANUP_DEADLINE');
	} finally {
		release.resolve();
		await work.catch(() => {});
		await bounded(app.completion, 'late cleanup');
	}
});

test('external cancellation during normal drain retains its exact reason and blocks later child work', async () => {
	const entered = deferred();

	const release = deferred();

	const external = new AbortController();

	const reason = new Error('client cancelled during drain');

	const app = createApplication({ providers: [] });

	await app.start();
	const work = app.run({ kind: 'request', signal: external.signal }, async (scope) => {
		entered.resolve();
		await release.promise;
		assert.equal(scope.context.signal.reason, reason);
		assert.equal(
			await rejected(
				scope
					.resolve(CORE_EXECUTION_OPERATIONS_TOKEN)
					.operation(() => assert.fail('child entered')),
			),
			reason,
		);
	});

	void work.catch(() => {});
	try {
		await entered.promise;
		const stop = app.stop();

		external.abort(reason);
		release.resolve();
		await work;
		assert.equal((await bounded(stop, 'cancelled drain')).successful, true);
	} finally {
		release.resolve();
		await work.catch(() => {});
		await app.stop();
	}
});

test('an explicitly supplied producer signal remains an independent caller cancellation source', async () => {
	const entered = deferred(),
		release = deferred();

	let producerSignal!: AbortSignal;

	const app = createApplication({
		providers: [
			{
				name: 'explicit-source',
				setup(scope) {
					producerSignal = scope.signal;
				},
			},
		],
	});

	await app.start();
	const work = app.run({ kind: 'request', signal: producerSignal }, async (scope) => {
		entered.resolve();
		await release.promise;
		assert.equal(scope.context.signal.aborted, true);
		assert.equal(scope.context.signal.reason, producerSignal.reason);
	});

	void work.catch(() => {});
	try {
		await entered.promise;
		const stop = app.stop();

		release.resolve();
		await bounded(work, 'explicit producer cancellation');
		assert.equal((await bounded(stop, 'explicit source shutdown')).successful, true);
	} finally {
		release.resolve();
		await work.catch(() => {});
		await app.stop();
	}
});

for (const kind of ['request', 'command'] as const) {
	test(`work after the commit of a ${kind} ${kind === 'request' ? 'keeps its time while the application stops' : 'is told that the application stops'}`, async () => {
		const committed = deferred();

		const release = deferred();

		const app = createApplication({
			providers: [],
			shutdownTimeoutMs: 200,
			postCommitTimeoutMs: 60_000,
		});

		let signal!: AbortSignal;

		await app.start();
		const work = app.run({ kind }, (scope) =>
			scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN).afterCommit(async () => {
				signal = scope.context.signal;
				committed.resolve();
				await release.promise;
				assert.equal(
					await scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN).operation(() => 7),
					7,
					'work after a commit starts tasks while the application stops',
				);
			}),
		);

		void work.catch(() => {});
		try {
			await bounded(committed.promise);
			const stop = app.stop();

			assert.equal(signal.aborted, kind === 'command');
			await pending(work);
			await pending(stop);

			if (kind === 'request') {
				release.resolve();
				await bounded(work);
				assert.equal((await bounded(stop)).successful, true);

				return;
			}

			const reason = signal.reason;

			release.resolve();
			assert.equal(await rejected(work), reason);
			assert.equal((await bounded(stop)).successful, true);
		} finally {
			release.resolve();
			await work.catch(() => {});
			await app.stop();
		}
	});
}

test('the cleanup deadline of a stop ends the time of work after a commit', async () => {
	const committed = deferred();

	const release = deferred();

	const app = createApplication({
		providers: [],
		shutdownTimeoutMs: 20,
		postCommitTimeoutMs: 60_000,
	});

	let signal!: AbortSignal;

	await app.start();
	const work = app.run({ kind: 'request' }, (scope) =>
		scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN).afterCommit(async () => {
			signal = scope.context.signal;
			committed.resolve();
			await release.promise;
		}),
	);

	try {
		await bounded(committed.promise);
		assert.equal((await bounded(app.stop())).timedOut, true);
		assert.equal(Reflect.get(signal.reason, 'code'), 'APPLICATION_CLEANUP_DEADLINE');
		await pending(work);
		release.resolve();
		await bounded(work);
		assert.equal((await bounded(app.completion)).successful, true);
	} finally {
		release.resolve();
		await bounded(app.completion);
	}
});
