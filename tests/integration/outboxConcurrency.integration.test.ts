import { expect, spyOn, test } from 'bun:test';

import { defineDurableListener } from '#bootstrap/listeners';
import type { DurableListener, SqlOutbox } from '#core/events/outbox/index';
import { runWithLogger } from '#core/logging/logger';

import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { withAdminConnection } from '../helpers/adminConnection';
import { defineTestApplication } from '../helpers/definedApplication';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { type OutboxFixture, withOutboxes } from '../helpers/outboxApplication';
import { refusedSqlError } from '../helpers/refusedSqlError';

/** One outbox whose only listener is `handle`, with the events `published` waiting for it. */
async function withListener(
	handle: DurableListener['handle'],
	published: readonly string[],
	work: (outbox: SqlOutbox, fixture: OutboxFixture) => Promise<void>,
	configuration?: Parameters<typeof withOutboxes>[2],
): Promise<void> {
	await withOutboxes(
		[{ listeners: [{ name: 'receipt', event: 'orders.created', handle }] }],
		async (fixture) => {
			const [outbox] = fixture.outboxes;

			if (!outbox) {
				throw new Error('Missing fixture outbox');
			}

			for (const id of published) {
				await fixture.publish(outbox, id);
			}

			await work(outbox, fixture);
		},
		configuration,
	);
}

/** A listener that holds every delivery until `release`, and reports when `count` are held. */
function holding(count: number) {
	const held: string[] = [];

	const full = deferred();

	const gate = deferred();

	const handle: DurableListener['handle'] = async (event) => {
		held.push(event.id);

		if (held.length === count) {
			full.resolve();
		}

		await gate.promise;
	};

	return { handle, held, full: full.promise, release: () => gate.resolve() };
}

/** Counts the claims an outbox asks its database for. */
function countClaims(fixture: OutboxFixture): () => number {
	let claims = 0;

	fixture.faults.beforeInvoke = (envelope) => {
		if (envelope.actor?.kind === 'system' && envelope.actor.policy === 'outbox.claim') {
			claims++;
		}
	};

	return () => claims;
}

test('a worker delivers as many events at once as its concurrency, and a stop lets them all finish', async () => {
	const listener = holding(3);

	await withListener(
		listener.handle,
		['order:1', 'order:2', 'order:3', 'order:4'],
		async (outbox, fixture) => {
			const stop = new AbortController();

			const running = outbox.work({ signal: stop.signal, concurrency: 3 });

			await bounded(Promise.race([listener.full, running]), 'three deliveries at once');
			stop.abort();
			listener.release();
			await bounded(running, 'the worker stops');

			expect(new Set(listener.held).size).toBe(3);
			expect(
				(await fixture.delivery()).map(({ status, attempts }) => `${status}:${attempts}`).sort(),
			).toEqual(['completed:1', 'completed:1', 'completed:1', 'pending:0']);
		},
	);
});

test('a failure that ends one delivery ends the worker after the others have finished', async () => {
	const listener = holding(2);

	const failure = new Error('the outcome cannot be stored');

	await withListener(
		listener.handle,
		['order:1', 'order:2', 'order:3'],
		async (outbox, fixture) => {
			const running = outbox.work({ signal: new AbortController().signal, concurrency: 2 });

			await bounded(Promise.race([listener.full, running]), 'two deliveries at once');

			let failures = 0;

			fixture.faults.beforeInvoke = (envelope) => {
				if (
					envelope.actor?.kind === 'system' &&
					envelope.actor.policy === 'outbox.finish' &&
					failures++ === 0
				) {
					throw failure;
				}
			};
			listener.release();

			await expect(bounded(running, 'the worker ends')).rejects.toBe(failure);
			expect((await fixture.delivery()).map(({ status }) => status).sort()).toEqual([
				'completed',
				'pending',
				'processing',
			]);
		},
	);
});

test('failures of several deliveries are reported together', async () => {
	const listener = holding(2);

	const failures = [new Error('first'), new Error('second')];

	await withListener(listener.handle, ['order:1', 'order:2'], async (outbox, fixture) => {
		const running = outbox.work({ signal: new AbortController().signal, concurrency: 2 });

		await bounded(Promise.race([listener.full, running]), 'two deliveries at once');

		const reported = [...failures];

		fixture.faults.beforeInvoke = (envelope) => {
			if (envelope.actor?.kind === 'system' && envelope.actor.policy === 'outbox.finish') {
				throw reported.shift();
			}
		};
		listener.release();

		const error = await bounded(running, 'the worker ends').catch((thrown: unknown) => thrown);

		expect(error).toBeInstanceOf(AggregateError);
		expect(new Set((error as AggregateError).errors)).toEqual(new Set(failures));
	});
});

test('the log names a delivery once that still runs after ten leases', async () => {
	const held = deferred();

	const gate = deferred();

	const lines: unknown[] = [];

	const write = (message: string, fields?: object) => {
		lines.push({ message, ...fields });
	};

	/** What is due after ten leases of a minute. */
	const due = new Map<unknown, () => void>();

	const startTimer = globalThis.setTimeout;

	const stopTimer = globalThis.clearTimeout;

	const starts = spyOn(globalThis, 'setTimeout').mockImplementation(((
		callback: () => void,
		delay?: number,
	) => {
		const timer = startTimer(callback, delay);

		if (delay === 600_000) {
			due.set(timer, callback);
		}

		return timer;
	}) as typeof setTimeout);

	const stops = spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
		due.delete(timer);
		stopTimer(timer as Timer);
	});

	const passTenLeases = () => {
		for (const [timer, callback] of due) {
			due.delete(timer);
			callback();
		}
	};

	try {
		await runWithLogger({ debug: write, info: write, warn: write, error: write }, () =>
			withListener(
				async (event) => {
					if (event.id === 'order:2') {
						held.resolve();
						await gate.promise;
					}
				},
				['order:1', 'order:2'],
				async (outbox, fixture) => {
					const stop = new AbortController();

					const running = outbox.work({ signal: stop.signal });

					await bounded(Promise.race([held.promise, running]), 'the second delivery');
					passTenLeases();
					passTenLeases();
					stop.abort();
					gate.resolve();
					await bounded(running, 'the worker stops');
					passTenLeases();

					expect((await fixture.delivery()).map(({ status }) => status)).toEqual([
						'completed',
						'completed',
					]);
				},
			),
		);
	} finally {
		starts.mockRestore();
		stops.mockRestore();
	}

	expect(lines).toEqual([
		{
			message: 'Outbox delivery still runs',
			eventId: 'order:2',
			listener: 'receipt',
			attempt: 1,
			maxAttempts: 5,
		},
	]);
});

test('an idle worker looks for work once per poll, whatever its concurrency', async () => {
	const listener = holding(4);

	await withListener(listener.handle, [], async (outbox, fixture) => {
		const claims = countClaims(fixture);

		const stop = new AbortController();

		const running = outbox.work({ signal: stop.signal, concurrency: 4, pollMs: 60_000 });

		// The one poll that finds nothing ends before a delivery that is published after it.
		while (claims() === 0) {
			await Bun.sleep(1);
		}

		await fixture.publish(outbox, 'order:1');
		stop.abort();
		await bounded(running, 'the worker stops');
		expect(claims()).toBe(1);
		expect(listener.held).toEqual([]);
	});
});

test('a loop takes the event its delivery published while another loop waits for its next poll', async () => {
	const waiting = deferred();

	const delivered = deferred();

	let publish = async () => {};

	await withListener(
		async ({ id }) => {
			if (id === 'order:1') {
				await waiting.promise;
				await publish();
			} else if (id === 'order:4') {
				delivered.resolve();
			}
		},
		['order:1', 'order:2'],
		async (outbox, fixture) => {
			let inVain = 0;

			publish = async () => {
				await fixture.publish(outbox, 'order:3');
				await fixture.db.unsafe(
					`UPDATE strata_outbox_delivery SET attempts = max_attempts WHERE event_id = 'order:3'`,
				);
				await fixture.publish(outbox, 'order:4');
			};
			// The other loop delivers order:2, looks once for more, and once more as it starts to wait.
			fixture.faults.afterExecute = (policy, _statement, rows) => {
				if (policy === 'outbox.claim' && !rows.length && ++inVain === 2) {
					waiting.resolve();
				}

				return undefined;
			};

			const stop = new AbortController();

			// A loop that waited for the next poll here would not deliver within this test.
			const running = outbox.work({ signal: stop.signal, concurrency: 2, pollMs: 600_000 });

			try {
				await bounded(Promise.race([delivered.promise, running]), 'the published event');
			} finally {
				waiting.resolve();
				stop.abort();
				await running;
			}

			// The attempts of order:3 are used up: the loop records that and looks again at once.
			expect((await fixture.delivery()).map(({ status }) => status).sort()).toEqual([
				'completed',
				'completed',
				'completed',
				'failed',
			]);
		},
	);
});

test('the loops of a worker claim side by side while there is work, and in turn once there is none', async () => {
	const listener = holding(2);

	await withListener(
		listener.handle,
		['order:1', 'order:2', 'order:3', 'order:4'],
		async (outbox, fixture) => {
			const stop = new AbortController();

			const running = outbox.work({ signal: stop.signal, concurrency: 2, pollMs: 1 });

			const sideBySide = deferred();

			const idle = deferred();

			let claims = 0;

			let claiming = 0;

			let met = 0;

			try {
				await bounded(Promise.race([listener.full, running]), 'two deliveries at once');
				fixture.faults.beforeInvoke = async (envelope) => {
					if (envelope.actor?.kind !== 'system' || envelope.actor.policy !== 'outbox.claim') {
						return;
					}

					if (++claiming === 2) {
						met++;
						sideBySide.resolve();
					}

					await sideBySide.promise;
					await Bun.sleep(1);
					claiming--;

					if (++claims === 30) {
						idle.resolve();
					}
				};
				listener.release();
				await bounded(Promise.race([sideBySide.promise, running]), 'two claims at once');
				await bounded(Promise.race([idle.promise, running]), 'claims that find nothing');
			} finally {
				sideBySide.resolve();
				stop.abort();
				await running;
			}

			// Each loop takes one event more, and finds once for itself that there is none.
			expect(met).toBeLessThan(5);
			expect((await fixture.delivery()).map(({ status }) => status)).toEqual(
				Array(4).fill('completed'),
			);
		},
	);
});

test('a stop ends the wait of a worker for a database connection', () =>
	withIsolatedPostgres(async (database) => {
		const listener = holding(1);

		await withListener(
			listener.handle,
			['order:1'],
			async (outbox, fixture) => {
				const claims = countClaims(fixture);

				const stop = new AbortController();

				const release = deferred();

				const connected = deferred();

				// The pool's only connection is busy for as long as this test holds it.
				const busy = fixture.transaction(async () => {
					connected.resolve();
					await release.promise;
				});

				await connected.promise;
				const running = outbox.work({ signal: stop.signal });

				try {
					while (claims() === 0) {
						await Bun.sleep(1);
					}

					stop.abort();
					await bounded(running, 'the worker stops without a connection');
				} finally {
					release.resolve();
					await busy;
				}

				expect(claims()).toBe(1);
				expect((await fixture.delivery())[0]).toMatchObject({ status: 'pending', attempts: 0 });
			},
			{ connection: { ...isolatedConnection(database), max: 1, poolTimeout: 60 } },
		);
	}, 'outbox_pool'));

test('OUTBOX_CONCURRENCY is how many events the worker of an application delivers at once', async () => {
	const listener = holding(2);

	const fixture = await defineTestApplication({
		register: {
			listeners: [
				defineDurableListener({
					name: 'receipt',
					event: 'orders.created',
					handle: async (event) => listener.handle(event, {} as never),
				}),
			],
		},
	});

	try {
		await withAdminConnection(isolatedConnection(fixture.database), fixture.database.url, (db) =>
			createOutboxMigration('outbox').up(db),
		);
		const worker = await fixture.app.boot({
			mode: 'outbox-worker',
			migrate: false,
			environment: { ...fixture.environment, OUTBOX_CONCURRENCY: '2' },
		});

		try {
			await worker.invoke({ kind: 'command' }, ({ database }) =>
				database.transaction(async (tx) => {
					await worker.outbox.publish(tx, 'orders.created', {});
					await worker.outbox.publish(tx, 'orders.created', {});
				}),
			);
			const running = worker.outboxWorker.start();

			await bounded(Promise.race([listener.full, running]), 'two deliveries at once');
			listener.release();
			await worker.outboxWorker.stop();
		} finally {
			listener.release();
			await worker.application.stop();
		}
	} finally {
		await fixture.cleanup();
	}
});

test('a worker takes the next delivery at once after one whose attempts are used up', async () => {
	const delivered = deferred<string>();

	await withListener(
		async (event) => delivered.resolve(event.id),
		['order:1', 'order:2'],
		async (outbox, fixture) => {
			await fixture.db.unsafe(
				`UPDATE strata_outbox_delivery SET status = 'processing', attempts = max_attempts,
					lease_until = 0, lease_token = 'dead' WHERE event_id = 'order:1'`,
			);

			const stop = new AbortController();

			// A worker that waited for its next poll here would not deliver within this test.
			const running = outbox.work({ signal: stop.signal, pollMs: 600_000 });

			try {
				expect(await bounded(Promise.race([delivered.promise, running]), 'the next delivery')).toBe(
					'order:2',
				);
			} finally {
				stop.abort();
				await running;
			}

			expect((await fixture.delivery()).map(({ status }) => status).sort()).toEqual([
				'completed',
				'failed',
			]);
		},
	);
});

test('a worker that loses its database while it records a delivery goes on, and delivers it again', async () => {
	const unreachable = await refusedSqlError();

	const again = deferred();

	let runs = 0;

	await withListener(
		async () => {
			if (++runs === 2) {
				again.resolve();
			}
		},
		['order:1'],
		async (outbox, fixture) => {
			let lost = false;

			const release = deferred();

			fixture.faults.beforeInvoke = async (envelope) => {
				const policy = envelope.actor?.kind === 'system' ? envelope.actor.policy : undefined;

				if (policy === 'outbox.finish' && !lost) {
					lost = true;
					release.resolve();
					throw unreachable;
				}
			};

			const stop = new AbortController();

			const running = outbox.work({ signal: stop.signal, pollMs: 1 });

			try {
				await bounded(Promise.race([release.promise, running]), 'the lost database');
				expect(await fixture.delivery()).toMatchObject([{ status: 'processing', attempts: 1 }]);
				await fixture.db.unsafe('UPDATE strata_outbox_delivery SET lease_until = 0');
				await bounded(Promise.race([again.promise, running]), 'the second delivery');
			} finally {
				stop.abort();
				await running;
			}

			expect(await fixture.delivery()).toMatchObject([{ status: 'completed', attempts: 2 }]);
		},
	);
});
