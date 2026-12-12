import { expect, test } from 'bun:test';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { defineRepository } from '@getstrata/core/database/definitions';
import { defineTable } from '@getstrata/core/database/table';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

async function bounded<T>(work: Promise<T>, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		return await Promise.race([
			work,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 3000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function gate() {
	let resolve = () => {};

	const promise = new Promise<void>((done) => {
		resolve = done;
	});

	return { promise, resolve };
}

const url = process.env.DATABASE_URL;

test.skipIf(!url)(
	'PostgreSQL overlapping roots have distinct sessions and hide uncommitted writes',
	async () => {
		if (!url) {
			throw Error('PostgreSQL test URL required');
		}

		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: { main: { driver: 'pgsql', url, max: 2 } },
			}),
		});

		const table = `owned_tx_${crypto.randomUUID().replaceAll('-', '')}`;

		const entered = gate();

		const release = gate();

		const failures: unknown[] = [];

		const pending: Promise<unknown>[] = [];

		let created = false;

		let firstSession: number | undefined;

		try {
			await app.start();
			await app.run(async (scope) => {
				await scope.resolve(DATABASE_SESSION_TOKEN).execute({
					text: `CREATE TABLE ${table}(value INTEGER PRIMARY KEY)`,
					params: [],
				});
				created = true;
			});
			const first = app.run((scope) =>
				scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (selected) => {
					firstSession = Number(
						(
							await selected.execute<{ id: number }>({
								text: 'SELECT pg_backend_pid() AS id',
								params: [],
							})
						)[0]?.id,
					);
					expect(Number.isFinite(firstSession)).toBe(true);
					await selected.execute({ text: `INSERT INTO ${table} VALUES ($1)`, params: [4] });
					entered.resolve();
					await release.promise;
					expect(
						Number(
							(
								await selected.execute<{ id: number }>({
									text: 'SELECT pg_backend_pid() AS id',
									params: [],
								})
							)[0]?.id,
						),
					).toBe(firstSession);
				}),
			);

			pending.push(first);
			void first.catch(() => entered.resolve());
			await bounded(entered.promise, 'first writer');
			const secondRun = app.run((scope) =>
				scope.resolve(DATABASE_SESSION_TOKEN).transaction(async (selected) => {
					const second = Number(
						(
							await selected.execute<{ id: number }>({
								text: 'SELECT pg_backend_pid() AS id',
								params: [],
							})
						)[0]?.id,
					);

					expect(Number.isFinite(second)).toBe(true);
					expect(second).not.toBe(firstSession);
					expect(
						await selected.execute({ text: `SELECT value FROM ${table}`, params: [] }),
					).toEqual([]);
				}),
			);

			pending.push(secondRun);
			await bounded(secondRun, 'overlapping transaction');
			release.resolve();
			await bounded(first, 'first commit');
			expect(
				await app.run((scope) =>
					scope
						.resolve(DATABASE_SESSION_TOKEN)
						.execute({ text: `SELECT value FROM ${table}`, params: [] }),
				),
			).toEqual([{ value: 4 }]);
		} catch (error) {
			failures.push(error);
		} finally {
			release.resolve();
			const outcomes = await Promise.allSettled(pending);

			for (const outcome of outcomes) {
				if (outcome.status === 'rejected') {
					failures.push(outcome.reason);
				}
			}

			if (created) {
				try {
					await app.run((scope) =>
						scope
							.resolve(DATABASE_SESSION_TOKEN)
							.execute({ text: `DROP TABLE ${table}`, params: [] }),
					);
					expect(
						await app.run((scope) =>
							scope.resolve(DATABASE_SESSION_TOKEN).execute({
								text: 'SELECT to_regclass($1) IS NOT NULL AS present',
								params: [table],
							}),
						),
					).toEqual([{ present: false }]);
				} catch (error) {
					failures.push(error);
				}
			}

			try {
				const stopped = await app.stop();

				if (!stopped.successful) {
					failures.push(new Error('Overlap cleanup failed', { cause: stopped }));
				}
			} catch (error) {
				failures.push(error);
			}
		}

		if (failures.length === 1) {
			throw failures[0];
		}

		if (failures.length) {
			throw new AggregateError(failures, 'Overlap and cleanup failed');
		}
	},
	30000,
);

test.skipIf(!url)(
	'PostgreSQL explicit roots keep callback locks and reject switching to another pool',
	async () => {
		if (!url) {
			throw Error('PostgreSQL test URL required');
		}

		const table = `owned_pool_${crypto.randomUUID().replaceAll('-', '')}`;

		const definition = defineRepository({
			name: 'owned.pool.records',
			table: defineTable<{ id: number; slug: string; quantity: number }, 'id'>({
				name: table,
				primaryKey: 'id',
				columns: ['id', 'slug', 'quantity'],
			}),
			dependencies: [] as const,
			create: (binding) => new BaseRepository(binding),
		});

		const app = createApplication({
			providers: [],
			services: createDatabaseBindings({
				default: 'main',
				connections: {
					main: { driver: 'pgsql', url, max: 2 },
					unrelated: { driver: 'pgsql', url, max: 1 },
				},
				repositories: [definition],
			}),
		});

		await app.start();
		try {
			await app.run(async (scope) => {
				const database = scope.resolve(DATABASE_SESSION_TOKEN);

				await database.execute({
					text: `CREATE TABLE ${table}(id SERIAL PRIMARY KEY, slug TEXT NOT NULL UNIQUE, quantity INTEGER NOT NULL DEFAULT 7)`,
					params: [],
				});
				try {
					await database.transaction(async (transaction) => {
						const scoped = transaction.repository(definition);

						const row = await scoped.create({ slug: 'owned' });

						expect(
							await scoped.query().where({ id: row.id }).lockForUpdate().first(),
						).toMatchObject({ slug: 'owned' });
						expect(await scoped.updateById(row.id, { quantity: 12 })).toMatchObject({
							quantity: 12,
						});
						await expect(
							(async () =>
								database
									.connection('unrelated')
									.repository(definition)
									.create({ slug: 'wrong-pool' }))(),
						).rejects.toThrow('transaction scope is not active');
					});
					expect(await database.repository(definition).findAll()).toMatchObject([
						{ slug: 'owned', quantity: 12 },
					]);
				} finally {
					await database.execute({ text: `DROP TABLE ${table}`, params: [] });
				}
			});
		} finally {
			const stopped = await app.stop();

			expect(stopped.successful).toBe(true);
		}
	},
	30000,
);
