import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import {
	installGracefulShutdownSignals,
	LifecycleCoordinator,
	REPEATED_SIGNAL_WINDOW_MS,
	resolveSupervisorPid,
	shutdownTimeoutWithMargin,
} from '#core/lifecycle/gracefulShutdown';

const signalCleanups: (() => void)[] = [];

afterEach(() => {
	for (const cleanup of signalCleanups.splice(0)) {
		cleanup();
	}
});

describe('gracefulShutdown', () => {
	test('runs registered handlers in registration order', async () => {
		const lifecycle = new LifecycleCoordinator();

		const order: string[] = [];

		lifecycle.register('first', async () => {
			order.push('first');
		});
		lifecycle.register('second', async () => {
			order.push('second');
		});

		await lifecycle.shutdown('TEST');

		expect(order).toEqual(['first', 'second']);
	});

	test('ignores duplicate shutdown requests', async () => {
		const lifecycle = new LifecycleCoordinator();

		let calls = 0;

		lifecycle.register('once', async () => {
			calls += 1;
		});

		await Promise.all([lifecycle.shutdown('TEST'), lifecycle.shutdown('TEST')]);

		expect(calls).toBe(1);
	});

	test('continues running handlers when one fails', async () => {
		const lifecycle = new LifecycleCoordinator();

		const order: string[] = [];

		const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

		lifecycle.register('broken', async () => {
			throw new Error('shutdown failed');
		});
		lifecycle.register('after', async () => {
			order.push('after');
		});

		await lifecycle.shutdown('TEST');

		errorSpy.mockRestore();
		expect(order).toEqual(['after']);
	});

	test('unregister removes a shutdown handler', async () => {
		const lifecycle = new LifecycleCoordinator();

		const order: string[] = [];

		const unregister = lifecycle.register('temporary', async () => {
			order.push('temporary');
		});

		lifecycle.register('permanent', async () => {
			order.push('permanent');
		});

		unregister();
		await lifecycle.shutdown('TEST');

		expect(order).toEqual(['permanent']);
	});

	test('installGracefulShutdownSignals is idempotent', () => {
		const lifecycle = new LifecycleCoordinator();

		const before = process.listenerCount('SIGUSR2');

		signalCleanups.push(installGracefulShutdownSignals(['SIGUSR2'], lifecycle));
		const afterFirst = process.listenerCount('SIGUSR2');

		signalCleanups.push(installGracefulShutdownSignals(['SIGUSR2'], lifecycle));

		expect(afterFirst).toBe(before + 1);
		expect(process.listenerCount('SIGUSR2')).toBe(afterFirst);
	});

	test('a signal during a shutdown the program started leaves the exit to the program', async () => {
		const lifecycle = new LifecycleCoordinator();

		const gate = Promise.withResolvers<void>();

		const exits: number[] = [];

		const originalExit = process.exit;

		process.exit = ((code?: number) => {
			exits.push(code ?? 0);
		}) as typeof process.exit;

		try {
			lifecycle.register('pending', () => gate.promise, 'drain');
			signalCleanups.push(installGracefulShutdownSignals(['SIGUSR2'], lifecycle));

			const shutdown = lifecycle.shutdown();

			process.emit('SIGUSR2');
			gate.resolve();
			await shutdown;
			await Bun.sleep(5);

			expect(exits).toEqual([]);
		} finally {
			gate.resolve();
			process.exit = originalExit;
		}
	});

	test('installGracefulShutdownSignals drains handlers before exiting', async () => {
		const lifecycle = new LifecycleCoordinator();

		const order: string[] = [];

		const originalExit = process.exit;

		let exitCode = -1;

		process.exit = ((code?: number) => {
			exitCode = code ?? 0;
		}) as typeof process.exit;

		lifecycle.register('cleanup', async () => {
			order.push('cleanup');
		});

		signalCleanups.push(installGracefulShutdownSignals(['SIGUSR2'], lifecycle));
		process.emit('SIGUSR2');

		await new Promise((resolve) => setTimeout(resolve, 20));

		process.exit = originalExit;

		expect(order).toEqual(['cleanup']);
		expect(exitCode).toBe(0);
	});
	describe('supervisor watch', () => {
		const supervisor = 4242;

		/** Installs with a captured poll, a controlled parent id and a recorded exit. */
		function supervised(lifecycle: LifecycleCoordinator, signals: NodeJS.Signals[] = ['SIGUSR2']) {
			const intervals = spyOn(globalThis, 'setInterval');

			const cleared = spyOn(globalThis, 'clearInterval');

			let parent = supervisor;

			const ppid = Object.getOwnPropertyDescriptor(process, 'ppid');

			Object.defineProperty(process, 'ppid', { configurable: true, get: () => parent });

			const exits: number[] = [];

			const exit = Promise.withResolvers<number>();

			const exiting = spyOn(process, 'exit').mockImplementation((code) => {
				exits.push(Number(code));
				exit.resolve(Number(code));

				return undefined as never;
			});

			let uninstall = () => {};

			signalCleanups.push(() => {
				uninstall();
				cleared.mockRestore();
				exiting.mockRestore();

				if (ppid) {
					Object.defineProperty(process, 'ppid', ppid);
				}
			});

			let call: unknown[] | undefined;

			let timer: unknown;

			try {
				uninstall = installGracefulShutdownSignals(signals, lifecycle, {
					supervisorPid: supervisor,
				});
				call = intervals.mock.calls.at(-1);
				timer = intervals.mock.results.at(-1)?.value;
			} finally {
				intervals.mockRestore();
			}

			const poll = call?.[0];

			if (typeof poll !== 'function' || call?.[1] !== 250) {
				throw new Error('Missing supervisor poll.');
			}

			return {
				poll: () => Reflect.apply(poll, undefined, []),
				orphan: () => {
					parent = 1;
				},
				cleared: () => cleared.mock.calls.filter(([id]) => id === timer).length,
				referenced: () => (timer as { hasRef(): boolean }).hasRef(),
				exits,
				exit: exit.promise,
				uninstall: () => uninstall(),
			};
		}

		test('the poll does not keep the process alive and does nothing while the parent remains', () => {
			const lifecycle = new LifecycleCoordinator();

			let stopped = 0;

			lifecycle.register('owner', () => {
				stopped++;
			});

			const watch = supervised(lifecycle);

			expect(watch.referenced()).toBe(false);
			watch.poll();
			watch.poll();
			expect([stopped, watch.exits, watch.cleared(), lifecycle.isShuttingDown]).toEqual([
				0,
				[],
				0,
				false,
			]);
			watch.uninstall();
			expect(watch.cleared()).toBe(1);
		});

		test('a lost parent runs the graceful shutdown once and exits with its result', async () => {
			const lifecycle = new LifecycleCoordinator();

			const reasons: string[] = [];

			lifecycle.register(
				'owner',
				({ reason }) => {
					reasons.push(reason);
				},
				'stop',
			);

			const watch = supervised(lifecycle);

			watch.orphan();
			watch.poll();
			watch.poll();
			expect(await watch.exit).toBe(0);
			expect(reasons).toEqual(['SUPERVISOR_EXIT']);
			expect(watch.exits).toEqual([0]);
			expect(watch.cleared()).toBeGreaterThanOrEqual(1);
			expect(process.listenerCount('SIGUSR2')).toBe(0);
		});

		test('a lost parent never forces the exit of a shutdown a signal started', async () => {
			const lifecycle = new LifecycleCoordinator();

			const drained = Promise.withResolvers<void>();

			lifecycle.register('owner', () => drained.promise, 'drain');

			const watch = supervised(lifecycle);

			process.emit('SIGUSR2');
			await Promise.resolve();
			watch.orphan();
			watch.poll();
			expect(watch.exits).toEqual([]);
			drained.resolve();
			expect(await watch.exit).toBe(0);
			expect(watch.exits).toEqual([0]);
		});

		test('a shutdown that does not finish exits non-zero at the coordinator deadline', async () => {
			const lifecycle = new LifecycleCoordinator({ timeoutMs: 1 });

			const logging = spyOn(console, 'error').mockImplementation(() => {});

			try {
				lifecycle.register('stuck', () => new Promise<void>(() => {}), 'drain');

				const watch = supervised(lifecycle);

				watch.orphan();
				watch.poll();
				expect(await watch.exit).toBe(1);
			} finally {
				logging.mockRestore();
			}
		});

		test('rejects a supervisor process id that is not a positive integer', () => {
			const lifecycle = new LifecycleCoordinator();

			for (const supervisorPid of [0, -1, 1.5, Number.NaN]) {
				expect(() =>
					installGracefulShutdownSignals(['SIGUSR2'], lifecycle, { supervisorPid }),
				).toThrow('Supervisor process id must be a positive integer.');
			}

			expect(process.listenerCount('SIGUSR2')).toBe(0);
		});
	});

	test('the longest native timer schedules only the remaining margin on expiry', async () => {
		const lifecycle = new LifecycleCoordinator({ ownerTimeoutMs: 2_147_483_647 });

		const timers = spyOn(globalThis, 'setTimeout');

		try {
			const shutdown = lifecycle.shutdown();

			// Shutdown installs the deadline in its first microtask.
			await Promise.resolve();
			const first = timers.mock.calls.findIndex((call) => call[1] === 2_147_483_647);

			const callback = timers.mock.calls[first]?.[0];

			if (typeof callback !== 'function') {
				throw new Error('Missing first deadline timer.');
			}

			clearTimeout(Number(timers.mock.results[first]?.value));
			Reflect.apply(callback, undefined, []);
			expect(timers.mock.calls.some((call) => call[1] === 250)).toBe(true);
			expect((await shutdown).successful).toBe(true);
		} finally {
			timers.mockRestore();
		}
	});

	test.each([1, 2_147_483_647])(
		'an outer coordinator gives its owner headroom for %i ms',
		async (ownerTimeoutMs) => {
			const lifecycle = new LifecycleCoordinator({ ownerTimeoutMs });

			lifecycle.register('owner', () => Bun.sleep(15));

			expect((await lifecycle.shutdown()).successful).toBe(true);
		},
	);
	test('phase order is independent of resource registration and all callers await the same drain', async () => {
		const lifecycle = new LifecycleCoordinator({ timeoutMs: 1000 });

		const order: string[] = [];

		let release!: () => void;

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		lifecycle.register(
			'database',
			() => {
				order.push('close');
			},
			'close',
		);
		lifecycle.register(
			'telemetry',
			() => {
				order.push('flush');
			},
			'flush',
		);
		lifecycle.register(
			'worker',
			async () => {
				order.push('drain');
				await gate;
			},
			'drain',
		);
		lifecycle.register(
			'admission',
			() => {
				order.push('stop');
			},
			'stop',
		);
		const first = lifecycle.shutdown('TEST');

		const second = lifecycle.shutdown('TEST_AGAIN');

		expect(first).toBe(second);
		await Bun.sleep(5);
		expect(order).toEqual(['stop', 'drain']);
		expect(() => lifecycle.register('late', () => {})).toThrow('during shutdown');
		release();
		expect((await first).successful).toBe(true);
		expect(order).toEqual(['stop', 'drain', 'flush', 'close']);
	});

	test('old unregister ownership cannot remove a replacement', async () => {
		const lifecycle = new LifecycleCoordinator();

		let calls = 0;

		const remove = lifecycle.register('owned', () => {
			calls += 100;
		});

		lifecycle.register('owned', () => {
			calls++;
		});
		remove();
		await lifecycle.shutdown();
		expect(calls).toBe(1);
	});

	test('failed drain forces admission closed and never closes infrastructure', async () => {
		const lifecycle = new LifecycleCoordinator();

		const order: string[] = [];

		const logging = spyOn(console, 'error').mockImplementation(() => {});

		try {
			lifecycle.register(
				'broken',
				() => {
					throw new Error('drain failed');
				},
				'drain',
			);
			lifecycle.register(
				'infra',
				() => {
					order.push('close');
				},
				'close',
			);
			lifecycle.register(
				'force',
				(context) => {
					expect(context.signal.aborted).toBe(true);
					order.push('force');
				},
				'force',
			);
			const result = await lifecycle.shutdown();

			expect(result.successful).toBe(false);
			expect(result.timedOut).toBe(false);
			expect(order).toEqual(['force']);
		} finally {
			logging.mockRestore();
		}
	});

	test('deadline aborts and forces once, with no late infrastructure closure', async () => {
		const lifecycle = new LifecycleCoordinator({ timeoutMs: 30 });

		let release!: () => void;

		let force = 0;

		let close = 0;

		let signal: AbortSignal | undefined;

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		lifecycle.register(
			'work',
			async (context) => {
				signal = context.signal;
				await gate;
			},
			'drain',
		);
		lifecycle.register(
			'infra',
			() => {
				close++;
			},
			'close',
		);
		let laterDrain = 0;

		lifecycle.register(
			'later drain',
			() => {
				laterDrain++;
			},
			'drain',
		);
		lifecycle.register(
			'force',
			() => {
				force++;
			},
			'force',
		);
		const result = await lifecycle.shutdown();

		expect(result.timedOut).toBe(true);
		expect(result.successful).toBe(false);
		expect(signal?.aborted).toBe(true);
		release();
		await Bun.sleep(5);
		expect(close).toBe(0);
		expect(laterDrain).toBe(0);
		expect(force).toBe(1);
		expect(await lifecycle.shutdown()).toEqual(result);
		expect(force).toBe(1);
	});

	test('a stop handler settling after the deadline never admits the next phase', async () => {
		const lifecycle = new LifecycleCoordinator({ timeoutMs: 30 });

		const stop = Promise.withResolvers<void>();

		let drains = 0;

		lifecycle.register('stop', () => stop.promise, 'stop');
		lifecycle.register(
			'drain',
			() => {
				drains++;
			},
			'drain',
		);

		try {
			const result = await lifecycle.shutdown();

			expect(result.successful).toBe(false);
			expect(result.timedOut).toBe(true);
			stop.resolve();
			await stop.promise;
			expect(drains).toBe(0);
		} finally {
			stop.resolve();
		}
	});

	test('a deadline and late drain failure force shutdown only once if a hook shadows its signal', async () => {
		const lifecycle = new LifecycleCoordinator({ timeoutMs: 30 });

		const drain = Promise.withResolvers<void>();

		let forced = 0;

		let closed = 0;

		lifecycle.register(
			'drain',
			async () => {
				await drain.promise;

				throw new Error('Drain failed after the deadline.');
			},
			'drain',
		);
		lifecycle.register(
			'force',
			({ signal }) => {
				forced++;
				Object.defineProperty(signal, 'aborted', { value: false });
			},
			'force',
		);
		lifecycle.register(
			'close',
			() => {
				closed++;
			},
			'close',
		);

		try {
			const result = await lifecycle.shutdown();

			expect(result.timedOut).toBe(true);
			expect(result.successful).toBe(false);
			drain.resolve();
			await drain.promise;
			await Promise.resolve();
			expect(forced).toBe(1);
			expect(closed).toBe(0);
		} finally {
			drain.resolve();
		}
	});

	test('flush and close failures retain non-success while other safe cleanup continues', async () => {
		const lifecycle = new LifecycleCoordinator();

		const order: string[] = [];

		const logging = spyOn(console, 'error').mockImplementation(() => {});

		try {
			lifecycle.register(
				'flush',
				() => {
					throw new Error('exporter failed');
				},
				'flush',
			);
			lifecycle.register(
				'close',
				() => {
					throw new Error('close failed');
				},
				'close',
			);
			lifecycle.register(
				'later',
				() => {
					order.push('closed');
				},
				'close',
			);
			const result = await lifecycle.shutdown();

			expect(result.successful).toBe(false);
			expect(result.errors.map((entry) => entry.phase)).toEqual(['flush', 'close']);
			expect(order).toEqual(['closed']);
		} finally {
			logging.mockRestore();
		}
	});

	test('signal ownership is uninstallable and a deliberate second signal exits once with failure status', async () => {
		const lifecycle = new LifecycleCoordinator({ timeoutMs: 30000 });

		const exits: number[] = [];

		const original = process.exit;

		const count = process.listenerCount('SIGUSR2');

		let now = 5_000;

		process.exit = ((code?: number) => {
			exits.push(code ?? 0);
		}) as typeof process.exit;
		const remove = installGracefulShutdownSignals(['SIGUSR2', 'SIGUSR1'], lifecycle, {
			now: () => now,
		});

		const gate = Promise.withResolvers<void>();

		try {
			lifecycle.register('pending', () => gate.promise, 'drain');
			process.emit('SIGUSR2');
			expect(lifecycle.isShuttingDown).toBe(true);
			expect(exits).toEqual([]);
			// A process-group signal reaches the process directly and again through `bun run`:
			// every delivery within the window, of either signal, is the same request.
			process.emit('SIGUSR2');
			process.emit('SIGUSR1');
			now = 5_000 + REPEATED_SIGNAL_WINDOW_MS - 1;
			process.emit('SIGUSR2');
			expect(exits).toEqual([]);
			now = 5_000 + REPEATED_SIGNAL_WINDOW_MS;
			process.emit('SIGUSR2');
			expect(exits).toEqual([1]);
			process.emit('SIGUSR1');
			expect(exits).toEqual([1]);
			gate.resolve();
			expect((await lifecycle.shutdown()).successful).toBe(true);

			expect(exits).toEqual([1]);
		} finally {
			gate.resolve();
			await lifecycle.shutdown();
			process.exit = original;
			remove();
		}
		expect(process.listenerCount('SIGUSR2')).toBe(count);
		for (const timeoutMs of [0, -1, Infinity, NaN, 1.5, 2_147_483_648]) {
			expect(() => new LifecycleCoordinator({ timeoutMs })).toThrow(RangeError);
		}
	});
});

test('failed force hooks are observed and cannot prevent other emergency handlers', async () => {
	const lifecycle = new LifecycleCoordinator();

	const logging = spyOn(console, 'error').mockImplementation(() => {});

	let forced = false;

	try {
		lifecycle.register(
			'broken-stop',
			() => {
				throw new Error('admission failed');
			},
			'stop',
		);
		lifecycle.register(
			'sync-force',
			() => {
				throw new Error('sync force failed');
			},
			'force',
		);
		lifecycle.register(
			'async-force',
			async () => {
				throw new Error('async force failed');
			},
			'force',
		);
		lifecycle.register(
			'remaining-force',
			() => {
				forced = true;
			},
			'force',
		);
		const result = await lifecycle.shutdown();

		await Bun.sleep(0);
		expect(result.successful).toBe(false);
		expect(forced).toBe(true);
		expect(logging).toHaveBeenCalledTimes(3);
	} finally {
		logging.mockRestore();
	}
});

test('unexpected coordinator rejection on a signal exits with failure status', async () => {
	class BrokenCoordinator extends LifecycleCoordinator {
		override shutdown(): Promise<never> {
			return Promise.reject(new Error('coordinator failed'));
		}
	}

	const logging = spyOn(console, 'error').mockImplementation(() => {});

	const exits: number[] = [];

	const original = process.exit;

	process.exit = ((code?: number) => {
		exits.push(code ?? 0);
	}) as typeof process.exit;
	const remove = installGracefulShutdownSignals(['SIGUSR2'], new BrokenCoordinator());

	try {
		process.emit('SIGUSR2');
		await Bun.sleep(0);
		expect(exits).toEqual([1]);
		expect(logging).toHaveBeenCalledTimes(1);
	} finally {
		remove();
		process.exit = original;
		logging.mockRestore();
	}
});

test('invalid environment timeout and runtime phase fail before registering resources', async () => {
	const before = process.env.SHUTDOWN_TIMEOUT_MS;

	try {
		for (const value of ['0', 'NaN', '2147483648']) {
			process.env.SHUTDOWN_TIMEOUT_MS = value;
			expect(() => new LifecycleCoordinator()).toThrow('SHUTDOWN_TIMEOUT_MS');
		}
	} finally {
		if (before === undefined) {
			delete process.env.SHUTDOWN_TIMEOUT_MS;
		} else {
			process.env.SHUTDOWN_TIMEOUT_MS = before;
		}
	}
	const coordinator = new LifecycleCoordinator({ timeoutMs: 1000 });

	let called = false;

	expect(() =>
		Reflect.apply(coordinator.register, coordinator, [
			'bad',
			() => {
				called = true;
			},
			'unsupported',
		]),
	).toThrow('Unknown shutdown phase');
	expect((await coordinator.shutdown()).successful).toBe(true);
	expect(called).toBe(false);
});

test('independent lifecycle owners cannot drain or unregister one another', async () => {
	const a = new LifecycleCoordinator();

	const b = new LifecycleCoordinator();

	const calls: string[] = [];

	const removeA = a.register('same-resource', () => {
		calls.push('A');
	});

	b.register('same-resource', () => {
		calls.push('B');
	});
	removeA();
	a.register('same-resource', () => {
		calls.push('A2');
	});
	await a.shutdown();
	expect(calls).toEqual(['A2']);
	expect(b.isShuttingDown).toBe(false);
	await b.shutdown();
	expect(calls).toEqual(['A2', 'B']);
});

test('signal installation rejects missing ownership before installing listeners', () => {
	const before = process.listenerCount('SIGUSR2');

	// @ts-expect-error An explicit lifecycle is required even for a custom signal list.
	expect(() => installGracefulShutdownSignals(['SIGUSR2'])).toThrow('explicit lifecycle');
	expect(process.listenerCount('SIGUSR2')).toBe(before);
});

test('late owner budget wins even when the process timeout is invalid at signal installation', async () => {
	const previous = process.env.SHUTDOWN_TIMEOUT_MS;

	const timers = spyOn(globalThis, 'setTimeout');

	let reads = 0;

	let published: number | undefined;

	try {
		process.env.SHUTDOWN_TIMEOUT_MS = 'invalid';
		const lifecycle = new LifecycleCoordinator({
			ownerTimeoutMs: () => {
				reads++;

				return published;
			},
		});

		expect(reads).toBe(0);
		published = 4567;
		expect((await lifecycle.shutdown()).successful).toBe(true);
		expect(reads).toBe(1);
		expect(timers.mock.calls.map((call) => call[1])).toContain(4817);
		const early = new LifecycleCoordinator({ ownerTimeoutMs: () => undefined, timeoutMs: 1234 });

		expect((await early.shutdown()).successful).toBe(true);
		expect(timers.mock.calls.map((call) => call[1])).toContain(1484);
		const unpublished = new LifecycleCoordinator({ ownerTimeoutMs: () => undefined });

		expect((await unpublished.shutdown()).successful).toBe(true);
		expect(timers.mock.calls.map((call) => call[1])).toContain(30250);
	} finally {
		timers.mockRestore();

		if (previous === undefined) {
			delete process.env.SHUTDOWN_TIMEOUT_MS;
		} else {
			process.env.SHUTDOWN_TIMEOUT_MS = previous;
		}
	}
});

test('shutdown margin preserves headroom within the native timer range', () => {
	expect(shutdownTimeoutWithMargin(4567)).toBe(4817);
	expect(shutdownTimeoutWithMargin(2147483647)).toBe(2147483647);
	expect(() => shutdownTimeoutWithMargin(0)).toThrow(RangeError);
});

describe('the supervisor a long-running command watches', () => {
	test('is STRATA_SUPERVISOR_PID when set, whatever started the command', () => {
		expect(resolveSupervisorPid({ STRATA_SUPERVISOR_PID: '41' }, 7)).toBe(41);
		expect(
			resolveSupervisorPid({ STRATA_SUPERVISOR_PID: '41', npm_command: 'run-script' }, 7),
		).toBe(41);
		expect(() => resolveSupervisorPid({ STRATA_SUPERVISOR_PID: 'x' }, 7)).toThrow(
			'STRATA_SUPERVISOR_PID',
		);
	});

	test('is the parent when a package runner started the command', () => {
		expect(resolveSupervisorPid({ npm_command: 'run-script' }, 7)).toBe(7);
	});

	test('is none for a shell, init or an orphan', () => {
		expect(resolveSupervisorPid({}, 7)).toBeUndefined();
		expect(resolveSupervisorPid({ npm_command: '' }, 7)).toBeUndefined();

		for (const parent of [1, 0, -1, 1.5, Number.NaN]) {
			expect(resolveSupervisorPid({ npm_command: 'run-script' }, parent)).toBeUndefined();
		}
	});
});

test('a registration can keep its failure out of the log for a shutdown its caller reports', async () => {
	const errors = spyOn(console, 'error').mockImplementation(() => {});

	try {
		for (const [reason, logged] of [
			['FINISHED', 0],
			['SIGTERM', 1],
		] as const) {
			errors.mockClear();
			const lifecycle = new LifecycleCoordinator({ timeoutMs: 1000 });

			const failure = new Error('boot failed');

			lifecycle.register(
				'boot',
				() => {
					throw failure;
				},
				'stop',
				{ logFailure: (shutdownReason) => shutdownReason !== 'FINISHED' },
			);

			const result = await lifecycle.shutdown(reason);

			// The failure is in the result in every case; only the log depends on the reason.
			expect(result.successful).toBe(false);
			expect(result.errors.map((entry) => entry.error)).toEqual([failure]);
			expect(errors).toHaveBeenCalledTimes(logged);
		}
	} finally {
		errors.mockRestore();
	}
});
