import { expect, test } from 'bun:test';

import { SimpleCache } from '@getstrata/core/cache/simpleCache';
import type { SqlOutbox } from '@getstrata/core/events/outbox';
import { defineJob, withoutOverlapping } from '@getstrata/core/queue/job';
import { createJobFlowMigration, JobFlows } from '@getstrata/core/queue/publicQueue';

import { ServiceContainer } from '../../src/core/contracts/container';
import { withOutboxes } from '../helpers/outboxApplication';

const migration = createJobFlowMigration('flows');

function required<T>(value: T | null | undefined): T {
	if (value == null) {
		throw new Error('Expected value.');
	}

	return value;
}

test('a chain retains its tenant-scoped uniqueness through a failure and resumes exactly at the failed step', async () => {
	const seen: string[] = [];

	let failing = true;

	const Step = defineJob({
		name: 'sync',
		dependencies: {},
		async handle({ message }: { message: string }, ctx) {
			const flow = required(ctx.flow);

			seen.push(message);
			await flow.transaction.execute({
				text: 'INSERT INTO effects VALUES ($1)',
				params: [message],
			});

			if (failing && flow.index === 1) {
				throw new Error('Failed job');
			}
		},
	});

	let outbox: SqlOutbox;

	const flows = new JobFlows(() => outbox, [Step]);

	await withOutboxes(
		[{ listeners: [flows.listener], maxAttempts: 1 }],
		async ({ db, transaction, outboxes }) => {
			outbox = required(outboxes[0]);
			await migration.up(db);
			await db.unsafe('CREATE TABLE effects(message text PRIMARY KEY)');
			const payload = { message: 'first' };

			const plan = [
				flows.step(Step, payload),
				flows.step(Step, { message: 'second' }),
				flows.step(Step, { message: 'third' }),
			];

			payload.message = 'changed';
			const start = () =>
				transaction((tx) => flows.chain(tx, plan, { name: 'work', unique: 'invoice' }));

			await expect(
				transaction(async (tx) => {
					await flows.chain(tx, plan, { unique: 'invoice' });
					throw new Error('rollback');
				}),
			).rejects.toThrow();
			expect(await outbox.processNext()).toBe(false);
			const ids = await Promise.all([start(), start()]);

			expect(ids.filter(Boolean)).toHaveLength(1);
			const id = required(ids[0] ?? ids[1]);

			const status = () => transaction((tx) => flows.status(tx, id));

			expect(await status()).toEqual({
				id,
				name: 'work',
				kind: 'chain',
				total: 3,
				completed: 0,
				failed: 0,
				finished: false,
				cancelled: false,
			});
			await expect(migration.down(db)).rejects.toMatchObject({
				cause: { message: expect.stringContaining('outstanding work') },
			});
			expect(await outbox.processNext()).toBe(true);
			expect(seen).toEqual(['first']);
			expect((await status())?.completed).toBe(1);
			expect(await outbox.processNext()).toBe(true);
			expect(await outbox.processNext()).toBe(false);
			expect(await status()).toMatchObject({ completed: 1, failed: 1, finished: false });
			expect(await db.unsafe('SELECT * FROM effects')).toEqual([{ message: 'first' }]);
			expect(await start()).toBeNull();
			failing = false;
			const failed = required((await outbox.listFailed())[0]);

			expect(await outbox.replay(failed.eventId, failed.listenerName)).toBe(true);
			expect(await outbox.processNext()).toBe(true);
			expect(await outbox.processNext()).toBe(true);
			expect(seen).toEqual(['first', 'second', 'second', 'third']);
			expect(await status()).toMatchObject({ completed: 3, failed: 0, finished: true });
			expect(await db.unsafe('SELECT plan,unique_key FROM strata_job_flow')).toEqual([
				{ plan: null, unique_key: null },
			]);
			await db.unsafe(
				"UPDATE strata_outbox_delivery SET status='pending', attempts=0, available_at=0, completed_at=NULL",
			);
			expect(await outbox.processNext()).toBe(true);
			expect(seen).toHaveLength(4);
			expect(await transaction((tx) => flows.cancel(tx, id))).toBe(false);
			const again = required(await start());

			expect(await transaction((tx) => flows.cancel(tx, again))).toBe(true);
			expect(await transaction((tx) => flows.status(tx, again))).toMatchObject({
				finished: true,
				cancelled: true,
			});
			await migration.down(db);
		},
	);
});

test('parallel batch deliveries keep independent progress and rollback active writes on cancellation', async () => {
	const entered = Promise.withResolvers<void>();

	const release = Promise.withResolvers<void>();

	const Step = defineJob({
		name: 'parallel',
		dependencies: {},
		async handle(_payload: object, ctx) {
			const flow = required(ctx.flow);

			await flow.transaction.execute({
				text: 'INSERT INTO effects VALUES ($1)',
				params: [flow.index],
			});

			if (flow.index === 0) {
				entered.resolve();
				await release.promise;
			}
		},
	});

	let outbox: SqlOutbox;

	const flows = new JobFlows(() => outbox, [Step]);

	await withOutboxes(
		[{ listeners: [flows.listener], maxAttempts: 1 }],
		async ({ db, transaction, outboxes }) => {
			outbox = required(outboxes[0]);
			await migration.up(db);
			await db.unsafe('CREATE TABLE effects(position int PRIMARY KEY)');
			const step = flows.step(Step, {});

			const id = required(await transaction((tx) => flows.batch(tx, [step, step, step])));

			const active = outbox.processNext();

			try {
				await entered.promise;
				expect(await outbox.processNext()).toBe(true);
				expect(await transaction((tx) => flows.status(tx, id))).toMatchObject({
					kind: 'batch',
					total: 3,
					completed: 1,
				});
				expect(await transaction((tx) => flows.cancel(tx, id))).toBe(true);
			} finally {
				release.resolve();
				await active;
			}
			expect(await outbox.processNext()).toBe(true);
			expect(await db.unsafe('SELECT * FROM effects')).toEqual([{ position: 1 }]);
			expect(await transaction((tx) => flows.status(tx, id))).toMatchObject({
				completed: 1,
				finished: true,
				cancelled: true,
			});
		},
	);
});

test('rejects invalid declarations and identity mismatches without running unscoped jobs', async () => {
	let calls = 0;

	const Tenant = defineJob({
		name: 'tenant',
		dependencies: {},
		tenantScope: 'database',
		handle(_payload: { value: string }) {
			calls++;
		},
	});

	let outbox: SqlOutbox;

	const flows = new JobFlows(() => outbox, [Tenant]);

	expect(() => new JobFlows(() => outbox, [Tenant, Tenant])).toThrow('Duplicate');
	expect(() => new JobFlows(() => outbox, []).step(Tenant, { value: '' })).toThrow('Unregistered');
	await withOutboxes(
		[{ listeners: [flows.listener], maxAttempts: 1 }],
		async ({ db, transaction, outboxes, run }) => {
			outbox = required(outboxes[0]);
			await migration.up(db);
			await transaction(async (tx) => {
				await expect(flows.batch(tx, [])).rejects.toThrow('1 to 128');
				await expect(flows.chain(tx, [{ name: 'missing', payload: {} }])).rejects.toThrow(
					'Unregistered',
				);
				await expect(flows.unique(tx, ' ', Tenant, { value: 'x' })).rejects.toThrow('Invalid');
				await expect(
					flows.unique(tx, 'large', Tenant, { value: '0'.repeat(262144) }),
				).rejects.toThrow('256 KiB');
			});
			const id = required(
				await transaction((tx) => flows.unique(tx, 'valid', Tenant, { value: 'x' })),
			);

			expect(await outbox.processNext()).toBe(true);
			expect(await transaction((tx) => flows.status(tx, id))).toMatchObject({
				failed: 1,
				completed: 0,
			});
			await run(async (database) => {
				const context = {
					database,
					signal: new AbortController().signal,
					services: new ServiceContainer(),
				};

				const event = {
					id: 'bad',
					name: flows.listener.event,
					version: 1,
					tenantId: null,
					payload: {},
				};

				await expect(flows.listener.handle(event, context)).rejects.toThrow(
					'Invalid flow delivery',
				);
				await expect(
					flows.listener.handle({ ...event, id: `flow.${id}.0`, tenantId: 1 }, context),
				).rejects.toThrow();
				await expect(
					flows.listener.handle({ ...event, id: `flow.${id}.1` }, context),
				).rejects.toThrow();
			});
			expect(calls).toBe(0);
		},
	);
});

test('overlap excludes a sibling step while the outer flow transaction is settling', async () => {
	const entered = Promise.withResolvers<void>();

	const release = Promise.withResolvers<void>();

	const cache = new SimpleCache();

	let called = 0;

	const Step = defineJob({
		name: 'overlap',
		dependencies: {},
		middleware: [
			async ({ context }, next) => {
				await next();

				if (context.flow?.index === 0) {
					entered.resolve();
					await release.promise;
				}
			},
			withoutOverlapping(cache, 'shared', 5000),
		],
		handle() {
			called++;
		},
	});

	let outbox: SqlOutbox;

	const flows = new JobFlows(() => outbox, [Step]);

	await withOutboxes(
		[{ listeners: [flows.listener], maxAttempts: 1 }],
		async ({ db, transaction, outboxes }) => {
			outbox = required(outboxes[0]);
			await migration.up(db);
			const step = flows.step(Step, {});

			const id = required(await transaction((tx) => flows.batch(tx, [step, step])));

			const active = outbox.processNext();

			try {
				await entered.promise;
				expect(await outbox.processNext()).toBe(true);
				expect(called).toBe(1);
			} finally {
				release.resolve();
				await active;
			}
			expect(await transaction((tx) => flows.status(tx, id))).toMatchObject({
				completed: 1,
				failed: 1,
			});
			const failed = required((await outbox.listFailed())[0]);

			expect(await outbox.replay(failed.eventId, failed.listenerName)).toBe(true);
			expect(await outbox.processNext()).toBe(true);
			expect(called).toBe(2);
			expect(await transaction((tx) => flows.status(tx, id))).toMatchObject({
				completed: 2,
				finished: true,
			});
		},
	);
});
