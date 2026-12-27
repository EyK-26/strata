import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import { SQL } from 'bun';

import { composeDefinition } from '../../src/bootstrap/application/compose';
import { NO_AUTH } from '../../src/bootstrap/application/noAuth';
import { resolveDatabaseOptions } from '../../src/bootstrap/databaseCommands';
import { openScheduledRuns } from '../../src/bootstrap/schedule';
import { SCHEDULED_RUN_STATEMENT } from '../../src/core/database/migrations/frameworkSchema';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import {
	createScheduledRuns,
	runDueScheduledTasks,
	Schedule,
	type ScheduledRun,
	type ScheduledRuns,
	SchedulerRunError,
} from '../../src/core/scheduler/schedule';
import { grantPostgresAppRolePrivileges } from '../../src/core/tenant/postgresAppRole';
import { cancelProxy } from '../helpers/cancelProxy';
import { postgresAdminTest } from '../helpers/infrastructure';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

const MINUTE = 60_000;

const now = new Date('2026-03-01T10:00:00Z');

const later = (minutes: number) => new Date(now.getTime() + minutes * MINUTE);

/** Claims the oldest open one of these minutes. */
function claimOn(runs: ScheduledRuns, ...minutes: number[]) {
	return runs.claim(
		'task',
		minutes.map((minute) => minute * MINUTE),
		60_000,
	);
}

async function held(runs: ScheduledRuns, ...minutes: number[]): Promise<ScheduledRun> {
	const run = await claimOn(runs, ...minutes);

	if (!run) {
		throw new Error(`Expected a claim of minute ${minutes.join(', ')}.`);
	}

	return run;
}

function runsOn(sql: SQL): ScheduledRuns {
	return createScheduledRuns((text, params) => sql.unsafe(text, [...params]));
}

interface Claims {
	readonly runs: ScheduledRuns;
	readonly sql: SQL;
	readonly url: string;
}

/** The claim table in a database of its own, reached on a pool of one as `schedule:run` does. */
function withClaims(work: (claims: Claims) => Promise<void>): Promise<void> {
	return withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await sql.unsafe(SCHEDULED_RUN_STATEMENT);
			await work({ runs: runsOn(sql), sql, url: database.url });
		} finally {
			await sql.close();
		}
	}, 'scheduled_runs');
}

const expire = (sql: SQL) =>
	sql.unsafe("UPDATE scheduled_run SET lease_until = now() - INTERVAL '1 second'");

test('a lease refuses every other claim until it ends, and a lease that ran out is taken over', () =>
	withClaims(async ({ runs, sql }) => {
		const first = await held(runs, 1);

		expect(await claimOn(runs, 1)).toBeUndefined();
		expect(await claimOn(runs, 2)).toBeUndefined();
		await expire(sql);

		// The same occurrence: its owner never finished it.
		const next = await held(runs, 1);

		expect(next.occurrence).toBe(MINUTE);
		expect(await runs.renew(first, 60_000)).toBe(false);
		expect(await runs.finish(first)).toBe(false);
		await runs.release(first);
		expect(await claimOn(runs, 1)).toBeUndefined();
		expect(await runs.renew(next, 60_000)).toBe(true);
		expect(await runs.finish(next)).toBe(true);
		// One row for each task, however often it runs.
		expect(await sql.unsafe('SELECT count(*)::int AS rows FROM scheduled_run')).toEqual([
			{ rows: 1 },
		]);
	}));

test('a finished occurrence and every earlier one stay closed; a released one does not', () =>
	withClaims(async ({ runs }) => {
		await runs.release(await held(runs, 5));
		expect(await runs.finish(await held(runs, 5))).toBe(true);
		expect(await claimOn(runs, 5)).toBeUndefined();
		expect(await claimOn(runs, 4, 5)).toBeUndefined();
		// The oldest open one of the minutes, not the oldest listed.
		expect((await held(runs, 4, 5, 6, 7)).occurrence).toBe(6 * MINUTE);
	}));

test('two runners catching up on one table run every minute of the window exactly once', () =>
	withClaims(async ({ runs, sql, url }) => {
		const peer = new SQL({ ...postgresUrlOptions(url), max: 1 });

		const seen: number[] = [];

		const schedule = new Schedule().command(
			'* * * * *',
			'task',
			({ scheduledAt }) => {
				seen.push((scheduledAt.getTime() - now.getTime()) / MINUTE);
			},
			{ catchUpMinutes: 5 },
		);

		try {
			// Which runner gets which minute differs from trial to trial.
			for (let trial = 0; trial < 20; trial++) {
				seen.length = 0;
				await sql.unsafe('TRUNCATE scheduled_run');
				await Promise.all(
					[runs, runsOn(peer)].map((each) => runDueScheduledTasks(schedule, now, { runs: each })),
				);
				expect(seen).toEqual([-5, -4, -3, -2, -1, 0]);
			}
		} finally {
			await peer.close();
		}
	}));

function worker(url: string, mode = 'once') {
	return Bun.spawn(
		[process.execPath, 'tests/fixtures/schedulerWorker.ts', url, now.toISOString(), mode],
		{ stdout: 'pipe', stderr: 'pipe' },
	);
}

async function result(child: ReturnType<typeof worker>) {
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	if (code !== 0) {
		throw new Error(`Scheduler child failed (${code}): ${stderr}`);
	}

	return JSON.parse(stdout) as { completed: number };
}

const effects = async (sql: SQL) =>
	(await sql.unsafe<{ count: number }[]>('SELECT count(*)::int AS count FROM effects'))[0]?.count;

const createEffects = 'CREATE TABLE effects (id SERIAL PRIMARY KEY)';

test(
	'six real scheduler processes of one minute give one run',
	() =>
		withClaims(async ({ sql, url }) => {
			await sql.unsafe(createEffects);
			const children = Array.from({ length: 6 }, () => worker(url));

			try {
				const results = await Promise.all(children.map(result));

				expect(results.reduce((total, item) => total + item.completed, 0)).toBe(1);
				expect(await effects(sql)).toBe(1);
				expect((await result(worker(url))).completed).toBe(0);
			} finally {
				for (const child of children) {
					child.kill();
				}
			}
		}),
	20_000,
);

test(
	'a killed owner is taken over after its lease, for the same occurrence',
	() =>
		withClaims(async ({ sql, url }) => {
			await sql.unsafe(createEffects);
			const child = worker(url, 'hold');

			try {
				const deadline = Date.now() + 10_000;

				while ((await effects(sql)) === 0) {
					if (Date.now() > deadline) {
						throw new Error('Scheduler owner did not start.');
					}

					await Bun.sleep(10);
				}

				child.kill('SIGKILL');
				await child.exited;

				while (
					(await sql.unsafe('SELECT 1 FROM scheduled_run WHERE lease_until < now()')).length === 0
				) {
					if (Date.now() > deadline) {
						throw new Error('Killed scheduler owner did not expire.');
					}

					await Bun.sleep(10);
				}

				expect((await result(worker(url, 'replay'))).completed).toBe(1);
				expect((await result(worker(url, 'replay'))).completed).toBe(0);
				// A side effect performed before death repeats: this is deliberately not exactly once.
				expect(await effects(sql)).toBe(2);
			} finally {
				child.kill();
			}
		}),
	20_000,
);

test('a task that is still running is not started again, because its lease is renewed', () =>
	withClaims(async ({ runs, url }) => {
		const peer = new SQL({ ...postgresUrlOptions(url), max: 1 });

		const entered = Promise.withResolvers<void>();

		const gate = Promise.withResolvers<void>();

		const first = new Schedule().command('* * * * *', 'task', async ({ assertOwnership }) => {
			entered.resolve();
			await gate.promise;
			await assertOwnership();
		});

		let overlaps = 0;

		const second = new Schedule().command('* * * * *', 'task', () => {
			overlaps++;
		});

		const running = runDueScheduledTasks(first, now, { runs, leaseMs: 600 });

		try {
			await entered.promise;
			await Bun.sleep(1300);
			const options = { runs: runsOn(peer), leaseMs: 600 };

			expect(await runDueScheduledTasks(second, later(1), options)).toBe(0);
			expect(overlaps).toBe(0);
			gate.resolve();
			expect(await running).toBe(1);
			expect(await runDueScheduledTasks(second, later(1), options)).toBe(1);
		} finally {
			gate.resolve();
			await running.catch(() => {});
			await peer.close();
		}
	}));

test('a failed occurrence is finished: no runner starts it again', () =>
	withClaims(async ({ runs }) => {
		const ran: string[] = [];

		const schedule = new Schedule()
			.command('* * * * *', 'throws', () => {
				ran.push('throws');

				throw new Error('business failed');
			})
			.command('* * * * *', 'fine', () => {
				ran.push('fine');
			});

		const failure = await runDueScheduledTasks(schedule, now, { runs }).catch(
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(SchedulerRunError);
		expect((failure as SchedulerRunError).failedTasks).toEqual(['throws']);
		expect(await runDueScheduledTasks(schedule, now, { runs })).toBe(0);
		expect(ran).toEqual(['throws', 'fine']);
	}));

test('catch-up runs the missed minutes once and never goes back behind one that ran', () =>
	withClaims(async ({ runs }) => {
		const seen: number[] = [];

		const schedule = new Schedule().command(
			'* * * * *',
			'task',
			({ scheduledAt }) => {
				seen.push((scheduledAt.getTime() - now.getTime()) / MINUTE);
			},
			{ catchUpMinutes: 2 },
		);

		expect(await runDueScheduledTasks(schedule, now, { runs })).toBe(3);
		expect(await runDueScheduledTasks(schedule, now, { runs })).toBe(0);
		// A host whose clock is behind repeats nothing.
		expect(await runDueScheduledTasks(schedule, later(-1), { runs })).toBe(0);
		expect(await runDueScheduledTasks(schedule, later(2), { runs })).toBe(2);
		expect(seen).toEqual([-2, -1, 0, 1, 2]);
	}));

test('an occurrence keeps its identity when the definition of its task changes', () =>
	withClaims(async ({ runs, sql }) => {
		const ids: string[] = [];

		const task = ({ occurrenceId }: { occurrenceId: string }) => {
			ids.push(occurrenceId);
		};

		const previous = new Schedule().command('* * * * *', 'stable-task', task);

		const next = new Schedule().command('*/1 * * * *', 'stable-task', task);

		expect(await runDueScheduledTasks(previous, now, { runs })).toBe(1);
		expect(await runDueScheduledTasks(next, now, { runs })).toBe(0);
		await sql.unsafe('TRUNCATE scheduled_run');
		expect(await runDueScheduledTasks(next, now, { runs })).toBe(1);
		expect(ids[1]).toBe(ids[0]);
	}));

test('a task that computes for longer than the limit of a claim statement keeps its connection', () =>
	withClaims(async ({ url }) => {
		const runs = openScheduledRuns({ url });

		try {
			await runs.now();
			const asked = runs.now();

			Bun.sleepSync(5_500);
			expect(await asked).toBeInstanceOf(Date);
		} finally {
			await runs.close();
		}
	}));

test(
	'a claim statement that gets no answer fails its task, and later tasks run',
	() =>
		withClaims(async ({ url }) => {
			const proxy = cancelProxy(url);

			const runs = openScheduledRuns({ url: proxy.url });

			const ran: string[] = [];

			// The claim of the first task gets no answer, then a renewal of the third one.
			const schedule = new Schedule()
				.command('* * * * *', 'unanswered-claim', () => {
					ran.push('unanswered-claim');
				})
				.command('* * * * *', 'next', () => {
					ran.push('next');
				})
				.command('* * * * *', 'unanswered-renewal', async ({ signal }) => {
					ran.push('unanswered-renewal');
					proxy.stall();
					await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
				})
				.command('* * * * *', 'last', () => {
					ran.push('last');
				});

			try {
				// The connection is open before it stalls.
				expect((await runs.now()).getTime()).toBeGreaterThan(0);
				proxy.stall();
				const failure = await runDueScheduledTasks(schedule, now, { runs, leaseMs: 1000 }).catch(
					(error: unknown) => error,
				);

				expect((failure as SchedulerRunError).failedTasks).toEqual([
					'unanswered-claim',
					'unanswered-renewal',
				]);
				expect(ran).toEqual(['next', 'unanswered-renewal', 'last']);
			} finally {
				await runs.close();
				proxy.stop();
			}
		}),
	30_000,
);

test('a task that holds the only pool connection past its lease keeps it', () =>
	withIsolatedPostgres(async (database) => {
		const app = await composeDefinition({
			root: tmpdir(),
			tenancy: 'none',
			frontend: 'api',
			auth: NO_AUTH,
			signIn: false,
			database: (environment) => resolveDatabaseOptions(environment),
			migrate: async () => {},
			register: { modules: [], models: [], policies: [], listeners: [], providers: [] },
		}).boot({
			environment: {
				APP_ENV: 'test',
				DATABASE_URL: database.url,
				DB_POOL_MAX: '1',
				CACHE_DRIVER: 'array',
				OTEL_SDK_DISABLED: 'true',
			},
			migrate: false,
			mode: 'command',
		});

		const runs = app.openScheduledRuns();

		try {
			await app.invoke({ kind: 'command' }, ({ database: session }) =>
				session.execute({ text: SCHEDULED_RUN_STATEMENT, params: [] }),
			);
			const schedule = await app.schedule();

			schedule.task('* * * * *', 'long', async ({ database: session, assertOwnership }) => {
				await session.transaction(async (transaction) => {
					await transaction.execute({ text: 'SELECT pg_sleep(1.5)', params: [] });
				});
				await assertOwnership();
			});

			expect(await runDueScheduledTasks(schedule, now, { runs, leaseMs: 600 })).toBe(1);
		} finally {
			await runs.close();
			await app.application.stop();
		}
	}, 'scheduled_runs'));

postgresAdminTest(
	'with workspaces only the operations login reads or writes the claims',
	async () => {
		await withPostgresProvisioningFixture(async (f) => {
			await f.admin.unsafe(SCHEDULED_RUN_STATEMENT);
			// Whatever granted them, `migrate` takes the runtime login's rights away.
			await f.admin.unsafe(`GRANT ALL ON scheduled_run TO ${f.runtimeRole}`);
			await grantPostgresAppRolePrivileges(f.admin, {
				database: f.databases[0],
				role: f.runtimeRole,
				rls: true,
			});
			const operations = f.runtimeRole.replace('_app_', '_operations_');

			f.ownRole(operations);
			// What docs/database-roles.md tells the owner to grant.
			await f.admin.unsafe(
				`CREATE ROLE ${operations} LOGIN PASSWORD '${f.password}' NOSUPERUSER NOCREATEDB
				NOCREATEROLE NOINHERIT BYPASSRLS`,
			);
			await f.admin.unsafe(`GRANT USAGE ON SCHEMA public TO ${operations}`);
			await f.admin.unsafe(`GRANT SELECT, INSERT, UPDATE ON scheduled_run TO ${operations}`);
			const login = f.connection(operations);

			const runs = runsOn(login);

			const claim = await held(runs, 1);

			expect(await runs.renew(claim, 60_000)).toBe(true);
			expect(await runs.finish(claim)).toBe(true);

			for (const statement of [
				'SELECT task FROM scheduled_run',
				"UPDATE scheduled_run SET finished = 0 WHERE task = 'task'",
				"DELETE FROM scheduled_run WHERE task = 'task'",
			]) {
				await expect(f.runtime.unsafe(statement)).rejects.toMatchObject({ errno: '42501' });
			}

			await expect(claimOn(runsOn(f.runtime), 2)).rejects.toMatchObject({
				errno: '42501',
			});
		});
	},
	60_000,
);
