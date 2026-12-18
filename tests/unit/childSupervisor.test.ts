import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';

import {
	availablePort,
	captureStream,
	createChildSupervisor,
	type ObservedChild,
	processGroupMembers,
	type SupervisorHost,
	throwFailures,
} from '../helpers/childSupervisor';

class FakeHost extends EventEmitter implements SupervisorHost {
	exitCode?: number | string | null;
	override once(event: 'SIGTERM', listener: () => void): this {
		return super.once(event, listener);
	}
	override removeListener(event: 'SIGTERM', listener: () => void): this {
		return super.removeListener(event, listener);
	}
}

const bun = process.execPath;

function supervisor(options: { killAfterMs?: number; onTerminate?: () => void } = {}) {
	const host = new FakeHost();

	const failures: unknown[] = [];

	const owner = createChildSupervisor({
		interruption: 'Fixture verification interrupted by SIGTERM.',
		failures,
		host,
		...options,
	});

	return { host, failures, owner };
}

const runOptions = {
	cwd: import.meta.dir,
	env: { PATH: process.env.PATH },
	failure: 'Child failed.',
};

/** A child that ignores SIGTERM, observed until it says the disposition is in place. */
async function stubbornChild(owner: ReturnType<typeof supervisor>['owner']) {
	let ready!: () => void;

	const started = new Promise<void>((resolve) => {
		ready = resolve;
	});

	const child = owner.observe(
		Bun.spawn(['sh', '-c', "trap '' TERM; echo ready; exec sleep 30"], {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		}),
		{ onStdout: (chunk) => chunk.includes('ready') && ready() },
	);

	await started;

	return child;
}

/** A child that exits on SIGTERM, observed once it is running. */
async function sleepingChild(
	owner: ReturnType<typeof supervisor>['owner'],
): Promise<ObservedChild> {
	let ready!: () => void;

	const started = new Promise<void>((resolve) => {
		ready = resolve;
	});

	const child = owner.observe(
		Bun.spawn(['sh', '-c', 'echo ready; exec sleep 30'], {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		}),
		{ onStdout: (chunk) => chunk.includes('ready') && ready() },
	);

	await started;

	return child;
}

describe('throwFailures', () => {
	test('throws nothing, the only failure, or one AggregateError', () => {
		expect(() => throwFailures([], 'none')).not.toThrow();
		const only = new Error('only');

		expect(() => throwFailures([only], 'one')).toThrow(only);
		try {
			throwFailures([only, 'second'], 'several');
			throw new Error('unreachable');
		} catch (error) {
			expect(error).toBeInstanceOf(AggregateError);
			expect((error as AggregateError).message).toBe('several');
			expect((error as AggregateError).errors).toEqual([only, 'second']);
		}
	});
});

describe('captureStream', () => {
	test('decodes multi-byte characters split across chunks', async () => {
		const bytes = new TextEncoder().encode('añb');

		const chunks: string[] = [];

		await captureStream(
			new ReadableStream({
				start(controller) {
					controller.enqueue(bytes.slice(0, 2));
					controller.enqueue(bytes.slice(2));
					controller.close();
				},
			}),
			(chunk) => chunks.push(chunk),
		);

		expect(chunks.join('')).toBe('añb');
	});
});

describe('run', () => {
	test('spawns the child and captures its exit code, stdout, stderr and stdin', async () => {
		const { owner, host } = supervisor();

		const result = await owner.run(
			[
				bun,
				'-e',
				'process.stdout.write("out:" + await Bun.stdin.text()); process.stderr.write("err"); process.exit(3)',
			],
			{ ...runOptions, input: 'piped' },
		);

		expect(result).toEqual({ code: 3, stdout: 'out:piped', stderr: 'err', output: 'out:pipederr' });
		owner.release();
		expect(host.listenerCount('SIGTERM')).toBe(0);
	});

	test('asserts the expected exit code with the caller message', async () => {
		const { owner } = supervisor();

		const failed = owner.run([bun, '-e', 'console.log("why"); process.exit(2)'], {
			...runOptions,
			expectCode: 0,
			exitMessage: (output) => `Installed child failed:\n${output}`,
		});

		await expect(failed).rejects.toThrow('Installed child failed:\nwhy');
		await expect(
			owner.run([bun, '-e', 'process.exit(2)'], { ...runOptions, expectCode: 2 }),
		).resolves.toMatchObject({ code: 2 });
		// A failed child is joined and no longer owned.
		expect(owner.retained.size).toBe(0);
		owner.release();
	});

	test('kills a child that outlives its timeout', async () => {
		const { owner } = supervisor();

		const result = await owner.run(['sleep', '30'], { ...runOptions, timeout: 100 });

		expect(result.code).toBe(137);
		owner.release();
	});
});

describe('SIGTERM', () => {
	test('interrupts the running child and every later step', async () => {
		const hooks: string[] = [];

		const { owner, host, failures } = supervisor({
			onTerminate: () => {
				hooks.push(owner.signal.aborted ? 'after abort' : 'before abort');
			},
		});

		let ready!: () => void;

		const started = new Promise<void>((resolve) => {
			ready = resolve;
		});

		const listener = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () => {
				ready();

				return new Response();
			},
		});

		const running = owner.run(
			[bun, '-e', `await fetch(${JSON.stringify(listener.url.href)}); setInterval(() => {}, 1000)`],
			runOptions,
		);

		// Signal only once the child runs: the interruption must reach it, not only the next step.
		await started;
		await listener.stop(true);
		host.emit('SIGTERM');

		await expect(running).rejects.toBe(owner.interruption);
		expect(host.exitCode).toBe(143);
		expect(hooks).toEqual(['after abort']);
		expect(owner.interrupted).toBe(true);
		expect(() => owner.check()).toThrow(owner.interruption);
		expect(() => owner.fetch('http://127.0.0.1:9/never')).toThrow(owner.interruption);
		await expect(owner.run([bun, '-e', ''], runOptions)).rejects.toBe(owner.interruption);
		owner.release();
		owner.release();
		expect(failures).toEqual([owner.interruption]);
		expect(host.listenerCount('SIGTERM')).toBe(0);
	});

	test('aborts a pending request', async () => {
		const { owner, host } = supervisor();

		let received!: () => void;

		const arrived = new Promise<void>((resolve) => {
			received = resolve;
		});

		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () => {
				received();

				return new Promise<Response>(() => {});
			},
		});

		try {
			const pending = owner.fetch(server.url);

			await arrived;
			host.emit('SIGTERM');
			await expect(pending).rejects.toBe(owner.interruption);
		} finally {
			await server.stop(true);
			owner.release();
		}
	});

	test('sends SIGKILL to a child still running after the grace period', async () => {
		const { owner, host, failures } = supervisor({ killAfterMs: 50 });

		const child = await stubbornChild(owner);

		host.emit('SIGTERM');
		await child.observation;
		expect(child.stopRequested).toBe(true);
		expect(child.child.signalCode).toBe('SIGKILL');
		owner.release();
		expect(failures).toEqual([owner.interruption]);
	});

	test('records a failing termination hook and still signals children', async () => {
		const hookFailure = new Error('hook');

		const { owner, host, failures } = supervisor({
			onTerminate: () => {
				throw hookFailure;
			},
		});

		const child = await sleepingChild(owner);

		host.emit('SIGTERM');
		await child.observation;
		expect(child.child.signalCode).toBe('SIGTERM');
		owner.release();
		expect(failures).toEqual([hookFailure, owner.interruption]);
	});

	test('reports a failure to signal an owned process', async () => {
		const { owner, host, failures } = supervisor();

		const refusal = new Error('cannot signal');

		const disown = owner.own({
			signal() {
				throw refusal;
			},
		});

		host.emit('SIGTERM');
		disown();
		owner.release();
		expect(failures).toEqual([refusal, owner.interruption]);
	});
});

describe('stop', () => {
	test('joins a child that stops on SIGTERM', async () => {
		const { owner } = supervisor();

		const child = await sleepingChild(owner);

		const outcome = await owner.stop(child);

		expect(outcome).toEqual({
			errors: [],
			terminal: { status: 'fulfilled', value: 143 },
			forced: false,
			requested: true,
		});
		expect(child.output).toBe('ready\n');
		owner.release();
	});

	test('forces a child that ignores SIGTERM', async () => {
		const { owner } = supervisor();

		const child = await stubbornChild(owner);

		const outcome = await owner.stop(child, 50);

		expect(outcome.forced).toBe(true);
		expect(outcome.terminal).toEqual({ status: 'fulfilled', value: 137 });
		owner.release();
	});

	test('reports a child that exited before its stop was requested', async () => {
		const { owner, host, failures } = supervisor();

		const child = owner.observe(
			Bun.spawn([bun, '-e', 'console.log("x".repeat(10))'], {
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
			}),
			{ tail: 4 },
		);

		await child.observation;
		const outcome = await owner.stop(child);

		expect(outcome).toMatchObject({ requested: false, forced: false, errors: [] });
		expect(child.output).toBe('xxx\n');
		// A joined child is no longer owned: SIGTERM has nothing left to signal.
		host.emit('SIGTERM');
		owner.release();
		expect(failures).toEqual([owner.interruption]);
	});

	test('refuses a child that another supervisor observes', async () => {
		const first = supervisor();

		const second = supervisor();

		const child = await sleepingChild(first.owner);

		await expect(second.owner.stop(child)).rejects.toThrow('Stop only a child');
		await first.owner.stop(child);
		first.owner.release();
		second.owner.release();
	});

	test('uses the signal function the caller supplied', async () => {
		const { owner } = supervisor();

		const signals: string[] = [];

		const spawned = Bun.spawn(['sleep', '30'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });

		const child = owner.observe(spawned, {
			signal: (signal) => {
				signals.push(signal);
				spawned.kill(signal);
			},
		});

		await owner.stop(child);
		expect(signals).toEqual(['SIGTERM']);
		owner.release();
	});
});

describe('availablePort', () => {
	test('returns a loopback port that is free once the probe has stopped', async () => {
		const port = await availablePort();

		expect(Number.isInteger(port) && port > 0 && port < 65536).toBe(true);
		const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() });

		expect(server.port).toBe(port);
		await server.stop(true);
	});
});

describe('processGroupMembers', () => {
	test.skipIf(process.platform !== 'linux')('lists live members of a process group', async () => {
		const leader = Bun.spawn(['sleep', '30'], {
			detached: true,
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
		});

		try {
			expect(await processGroupMembers(leader.pid)).toEqual([leader.pid]);
		} finally {
			leader.kill('SIGKILL');
			await leader.exited;
		}

		expect(await processGroupMembers(leader.pid)).toEqual([]);
	});
});
