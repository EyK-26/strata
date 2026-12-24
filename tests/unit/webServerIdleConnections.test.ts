import { expect, test } from 'bun:test';

import { closeIdleConnections } from '../../src/bootstrap/web/idleConnections';

type Step = (server: FakeServer, active: Set<unknown>) => void;

interface FakeServer {
	pendingRequests: number;
	pendingWebSockets: number;
	stop(force?: boolean): Promise<void>;
}

/** A clock that only moves when the loop sleeps; `script` changes the server at given times. */
function harness(script: Record<number, Step> = {}) {
	let time = 0;

	const sleeps: number[] = [];

	const forced: number[] = [];

	const active = new Set<unknown>();

	const drain = Promise.withResolvers<void>();

	const server: FakeServer = {
		pendingRequests: 0,
		pendingWebSockets: 0,
		async stop(force) {
			expect(force).toBeTrue();
			forced.push(time);
			drain.resolve();
		},
	};

	const clock = {
		now: () => time,
		sleep: async (ms: number) => {
			sleeps.push(ms);

			// A loop that never closes ends here instead of hanging the test.
			if (sleeps.length > 100) {
				drain.resolve();
			}

			time += ms;
			script[time]?.(server, active);
		},
	};

	return { active, clock, drain, forced, server, sleeps };
}

test('closes exactly when the grace period is reached', async () => {
	const { active, clock, drain, forced, server } = harness();

	await closeIdleConnections(server, active, drain.promise, { ...clock, graceMs: 200 });

	expect(forced).toEqual([200]);
});

const busy: Record<string, [Step, Step]> = {
	'a pending request': [
		(server) => {
			server.pendingRequests = 1;
		},
		(server) => {
			server.pendingRequests = 0;
		},
	],
	'a tracked handler': [
		(_server, active) => {
			active.add('handler');
		},
		(_server, active) => {
			active.clear();
		},
	],
	'a pending WebSocket': [
		(server) => {
			server.pendingWebSockets = 1;
		},
		(server) => {
			server.pendingWebSockets = 0;
		},
	],
};

for (const [name, [begin, end]] of Object.entries(busy)) {
	test(`${name} restarts the grace period`, async () => {
		const { active, clock, drain, forced, server } = harness({ 150: begin, 400: end });

		await closeIdleConnections(server, active, drain.promise, { ...clock, graceMs: 200 });

		expect(forced).toEqual([600]);
	});
}

test('returns without closing or waiting when the drain already finished', async () => {
	const { active, clock, drain, forced, server, sleeps } = harness();

	drain.resolve();
	await closeIdleConnections(server, active, drain.promise, { ...clock, graceMs: 0 });

	expect(forced).toEqual([]);
	expect(sleeps).toEqual([]);
});

test('returns without closing when the drain finishes during the grace period', async () => {
	const held = harness({ 100: () => held.drain.resolve() });

	await closeIdleConnections(held.server, held.active, held.drain.promise, {
		...held.clock,
		graceMs: 200,
	});

	expect(held.forced).toEqual([]);
	expect(held.sleeps).toEqual([50, 50]);
});

test('a failed drain fails the call with its error', async () => {
	const { active, clock, drain, forced, server } = harness();

	drain.reject(new Error('drain failed'));

	await expect(closeIdleConnections(server, active, drain.promise, clock)).rejects.toThrow(
		'drain failed',
	);
	expect(forced).toEqual([]);
});

test('a failed forced close fails the call with its error', async () => {
	const { active, clock, drain, server } = harness();

	server.stop = async () => {
		throw new Error('close failed');
	};

	await expect(
		closeIdleConnections(server, active, drain.promise, { ...clock, graceMs: 0 }),
	).rejects.toThrow('close failed');
});

test('false leaves the connections to the drain', async () => {
	const { active, clock, drain, forced, server, sleeps } = harness();

	const finished = closeIdleConnections(server, active, drain.promise, {
		...clock,
		graceMs: false,
	});

	drain.resolve();
	await finished;

	expect(forced).toEqual([]);
	expect(sleeps).toEqual([]);
});

test('the default grace period is two seconds', async () => {
	const { active, clock, drain, forced, server } = harness();

	await closeIdleConnections(server, active, drain.promise, clock);

	expect(forced).toEqual([2000]);
});
