import { afterAll, describe, expect, test } from 'bun:test';

import { createCacheStore } from '#core/cache/createCacheStore';
import { CacheRepository } from '#core/cache/repository';
import type { ExecutionEnvelope } from '#core/contracts/application';
import { currentWorkspace, runWithWorkspace } from '#core/workspace/workspaceContext';
import { runWithWorkspaceDatabase } from '#core/workspace/workspaceDatabaseScope';

import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { createAppSchedule } from '../../src/bootstrap/schedule';
import { withPolicyPersistence } from '../helpers/policyPersistence';
import { createQueuePersistenceFixture } from '../helpers/queuePersistence';

const fixture = await createQueuePersistenceFixture();

const invoke = createPersistenceInvocation(fixture.application);

afterAll(async () => {
	await fixture.close();
});

const workspace = { id: 7, slug: 'seven' };

const arrayCache = () =>
	new CacheRepository(createCacheStore({ driver: 'array', ttlMs: 60_000, maxEntries: 10 }));

const systemCommand: ExecutionEnvelope = {
	kind: 'command',
	actor: { kind: 'system', policy: 'fixture.command' },
};

/**
 * Commands and scheduled tasks are application-wide work. Workspace context, and with it the
 * workspace cache partition, is entered only together with the workspace database scope.
 */
describe('workspace context in commands and scheduled tasks', () => {
	test('a system command runs outside any workspace and uses the application-wide cache', async () => {
		const cache = arrayCache();

		const observed = await invoke(systemCommand, async () => {
			await cache.put('report', 'global');

			return currentWorkspace();
		});

		expect(observed).toBeNull();
		expect(await cache.get('report')).toBe('global');
		expect(await runWithWorkspace(workspace, () => cache.get('report'))).toBeUndefined();
	});

	test('scheduled tasks run as system work outside any workspace', async () => {
		let observed: unknown = 'unset';

		const schedule = createAppSchedule({
			environment: { FEATURE_SIEM_EXPORT: 'true' },
			auditExport: async () => 0,
			invoke: (envelope, work) =>
				invoke(envelope, async (ports) => {
					expect(envelope).toMatchObject({
						kind: 'job',
						externalId: 'fixture',
						actor: { kind: 'system', policy: 'scheduler.task' },
						metadata: { taskName: 'audit-export' },
					});
					observed = currentWorkspace();

					return work(ports);
				}),
		});

		const auditTask = schedule.tasksList().find((task) => task.name === 'audit-export');

		expect(auditTask).toBeDefined();
		await auditTask?.run({
			taskName: 'audit-export',
			occurrenceId: 'fixture',
			scheduledAt: new Date(),
			signal: new AbortController().signal,
			assertOwnership: async () => {},
		});

		expect(observed).toBeNull();
	});

	test('per-workspace command work enters the workspace scope, which also partitions the cache', async () => {
		const cache = arrayCache();

		await withPolicyPersistence(
			{ unsafe: async <T>() => [] as T[] },
			async ({ database, policy }) => {
				// The envelope names the workspace, but nothing is workspace-scoped until work enters it.
				expect(currentWorkspace()).toBeNull();

				await runWithWorkspaceDatabase(database, policy, workspace, async () => {
					await cache.put('report', 'workspace seven');
				});
			},
			{ envelope: { ...systemCommand, workspace: { id: workspace.id } } },
		);

		expect(await cache.get('report')).toBeUndefined();
		expect(await runWithWorkspace(workspace, () => cache.get('report'))).toBe('workspace seven');
	});

	test('a system command without a workspace enters each workspace in turn', async () => {
		const cache = arrayCache();

		const other = { id: 8, slug: 'eight' };

		const seen = await invoke(systemCommand, async ({ database, policy }) => {
			const settings: Array<{ setting: string; workspace: number | undefined }> = [];

			for (const entered of [workspace, other]) {
				await runWithWorkspaceDatabase(database, policy, entered, async (child) => {
					const [row] = await child.execute<{ workspace_id: string }>({
						text: "SELECT current_setting('app.workspace_id', true) AS workspace_id",
						params: [],
					});

					settings.push({ setting: String(row?.workspace_id), workspace: currentWorkspace()?.id });
					await cache.put('report', `workspace ${entered.slug}`);
				});
			}

			return settings;
		});

		expect(seen).toEqual([
			{ setting: '7', workspace: 7 },
			{ setting: '8', workspace: 8 },
		]);
		expect(await cache.get('report')).toBeUndefined();
		expect(await runWithWorkspace(workspace, () => cache.get('report'))).toBe('workspace seven');
		expect(await runWithWorkspace(other, () => cache.get('report'))).toBe('workspace eight');
	});

	test("a workspace scope inside another workspace's transaction is refused", async () => {
		let inner = 0;

		await invoke(systemCommand, async ({ database, policy }) => {
			await runWithWorkspaceDatabase(database, policy, workspace, async (child) => {
				await runWithWorkspaceDatabase(child, policy, workspace, async () => {
					inner++;
				});
				await expect(
					runWithWorkspaceDatabase(child, policy, { id: 8, slug: 'eight' }, async () => {
						inner += 10;
					}),
				).rejects.toThrow(
					"Established workspace identity mismatch: a workspace scope cannot be entered inside another workspace's transaction.",
				);
			});
		});

		expect(inner).toBe(1);
	});

	test('only system commands and jobs without a workspace may choose one', async () => {
		const refused: ExecutionEnvelope[] = [
			{ kind: 'command' },
			{ kind: 'command', actor: { kind: 'principal', claims: { user: 1 } } },
			{ kind: 'request', actor: { kind: 'system', policy: 'fixture.request' } },
			{ kind: 'job', actor: { kind: 'principal', claims: { user: 1 } } },
			{ ...systemCommand, workspace: { id: 8 } },
		];

		for (const envelope of refused) {
			let calls = 0;

			await invoke(envelope, async ({ database, policy }) => {
				await expect(
					runWithWorkspaceDatabase(database, policy, workspace, async () => {
						calls++;
					}),
				).rejects.toThrow('Established workspace identity mismatch.');
			});
			expect(calls).toBe(0);
		}

		const job = await invoke(
			{ kind: 'job', actor: { kind: 'system', policy: 'scheduler.task' } },
			({ database, policy }) =>
				runWithWorkspaceDatabase(database, policy, workspace, () => currentWorkspace()?.id),
		);

		expect(job).toBe(7);
	});
});

test('workspace schedules enumerate active work separately and roll back on lost ownership', async () => {
	const settings: string[] = [];

	const base = { invoke, environment: {}, auditExport: async () => 0 };

	expect(() =>
		createAppSchedule(base).forEachWorkspace('* * * * *', 'unconfigured', () => {}),
	).toThrow('operations');
	const schedule = createAppSchedule({ ...base, operations: invoke });

	const taskContext = {
		taskName: 'sweep',
		signal: new AbortController().signal,
		scheduledAt: new Date(),
		occurrenceId: 'due',
		assertOwnership: async () => {},
	};

	schedule.task('* * * * *', 'sweep', async ({ database }) => {
		expect(currentWorkspace()).toBeNull();
		await database.execute({
			text: 'CREATE TABLE workspaces(id integer PRIMARY KEY, slug text, status text, processed integer DEFAULT 0)',
			params: [],
		});
		await database.execute({
			text: "INSERT INTO workspaces SELECT id, id::text, CASE WHEN id=2 THEN 'suspended' ELSE 'active' END, 0 FROM generate_series(1,102) id",
			params: [],
		});
	});
	schedule.forEachWorkspace('* * * * *', 'per workspace', async ({ database, workspace }) => {
		expect(currentWorkspace()?.id).toBe(workspace.id);
		const rows = await database.execute<{ slug: string }>({
			text: "UPDATE workspaces SET processed=processed+1 WHERE id=current_setting('app.workspace_id')::integer RETURNING slug",
			params: [],
		});

		expect(rows[0]?.slug).toEqual(workspace.slug);
		settings.push(workspace.slug);
	});
	const [globalTask, scoped] = schedule.tasksList();

	if (!globalTask || !scoped) {
		throw new Error('Missing tasks');
	}

	await globalTask.run(taskContext);
	await expect(
		scoped.run({
			...taskContext,
			assertOwnership: async () => {
				if (settings.length) {
					throw Error('lease lost');
				}
			},
		}),
	).rejects.toThrow('lease lost');
	settings.length = 0;
	await scoped.run(taskContext);
	expect(settings).toHaveLength(101);
	expect(settings).not.toContain('2');
	expect(settings.at(-1)).toEqual('102');
	expect(currentWorkspace()).toBeNull();
	expect(
		await invoke(systemCommand, ({ database }) =>
			database.execute({
				text: "SELECT id FROM workspaces WHERE processed <> (status='active')::integer",
				params: [],
			}),
		),
	).toHaveLength(0);
});

test('a workspace schedule goes on past a failing workspace, and stops at a lost lease', async () => {
	const visited: number[] = [];

	const schedule = createAppSchedule({
		invoke,
		operations: invoke,
		environment: {},
		auditExport: async () => 0,
	});

	await invoke(systemCommand, async ({ database }) => {
		await database.execute({ text: 'DROP TABLE IF EXISTS workspaces', params: [] });
		await database.execute({
			text: 'CREATE TABLE workspaces(id integer PRIMARY KEY, slug text, status text)',
			params: [],
		});
		await database.execute({
			text: "INSERT INTO workspaces SELECT id, id::text, 'active' FROM generate_series(1,13) id",
			params: [],
		});
	});
	schedule.forEachWorkspace('* * * * *', 'failing', ({ workspace }) => {
		visited.push(workspace.id);

		if (workspace.id > 1) {
			throw new Error(`workspace ${workspace.id} failed`);
		}
	});
	const [task] = schedule.tasksList();

	if (!task) {
		throw new Error('Missing task');
	}

	const context = {
		taskName: 'failing',
		signal: new AbortController().signal,
		scheduledAt: new Date(),
		occurrenceId: 'due',
		assertOwnership: async () => {},
	};

	await expect(task.run(context)).rejects.toThrow(
		'12 workspace visit(s) failed; workspace ids: 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, ...',
	);
	expect(visited).toHaveLength(13);

	visited.length = 0;
	await expect(
		task.run({
			...context,
			assertOwnership: async () => {
				if (visited.length > 1) {
					throw new Error('lease lost');
				}
			},
		}),
	).rejects.toThrow('lease lost');
	expect(visited).toEqual([1, 2]);
});
