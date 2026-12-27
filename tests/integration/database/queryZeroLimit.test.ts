import { expect, test } from 'bun:test';

import { defineModel as defineLegacyModel } from '#core/database/definitions';
import { RecordNotFoundError } from '#core/database/errors';
import {
	DB,
	defineModel,
	field,
	Model,
	type ModelAttributes,
	modelTable,
} from '#core/database/model';
import { hasMany } from '#core/database/relationships';
import type { DatabaseSession } from '#core/database/session';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

class Workspace extends defineModel({
	table: 'zero_workspaces',
	fields: { id: field.number(), name: field.string() },
}) {
	projects() {
		return this.hasMany(Project, 'workspace_id');
	}
	noProjects() {
		return this.projects().limit(0);
	}
	noTasks() {
		return this.tasks().limit(0);
	}
	noFirstProject() {
		return this.hasOne(EmptyProject, 'workspace_id');
	}
	tasks() {
		return this.hasManyThrough(Task, Project, 'workspace_id', 'project_id');
	}
}

class Project extends defineModel({
	table: 'zero_projects',
	fields: { id: field.number(), workspace_id: field.number(), name: field.string() },
}) {}

class Task extends defineModel({
	table: 'zero_tasks',
	fields: { id: field.number(), project_id: field.number(), name: field.string() },
}) {}

const workspaces = modelTable(Workspace);

const projects = modelTable(Project);

const EmptyProject = defineLegacyModel({
	name: 'EmptyProject',
	table: projects,
	attributes: {},
	dependencies: [],
	scopes: [(query) => query.limit(0)],
	construct: (state, binding) => new Model(state, binding),
});

const workspaceProjects = hasMany<
	ModelAttributes<Workspace>,
	ModelAttributes<Project>,
	'id',
	'workspace_id'
>({
	name: 'projects',
	localKey: 'id',
	foreignKey: 'workspace_id',
});

function populated(work: (db: DatabaseSession, selects: string[]) => Promise<void>) {
	const selects: string[] = [];

	return withIsolatedBoundDatabase(
		'zero_limits',
		{
			definition: { default: 'main', models: [Workspace, Project, Task, EmptyProject] },
			observe: (statement) => {
				if (statement.text.startsWith('SELECT')) {
					selects.push(statement.text);
				}
			},
		},
		async (db) => {
			for (const text of [
				'CREATE TABLE zero_workspaces(id INTEGER PRIMARY KEY,name TEXT)',
				'CREATE TABLE zero_projects(id INTEGER PRIMARY KEY,workspace_id INTEGER,name TEXT)',
				'CREATE TABLE zero_tasks(id INTEGER PRIMARY KEY,project_id INTEGER,name TEXT)',
				"INSERT INTO zero_workspaces VALUES (1,'engineering'),(2,'design')",
				"INSERT INTO zero_projects VALUES (1,1,'api'),(2,1,'cli')",
				"INSERT INTO zero_tasks VALUES (1,1,'routes'),(2,2,'commands')",
			]) {
				await db.execute({ text, params: [] });
			}

			await DB.run(db, () => work(db, selects));
		},
	);
}

test('model and projected reads honor zero on a populated table', () =>
	populated(async (_db, selects) => {
		const ordered = () => Workspace.query().orderBy({ id: 'asc' });

		expect((await ordered().first())?.id).toBe(1);
		expect((await ordered().findOrFail(2)).id).toBe(2);
		expect(await ordered().exists()).toBe(true);
		expect(await ordered().value('name')).toBe('engineering');
		expect(await ordered().select('name').first()).toEqual({ name: 'engineering' });
		expect(selects.every((statement) => statement.endsWith(' LIMIT 1'))).toBe(true);
		selects.length = 0;

		const query = ordered().limit(0);

		const projection = query.select('name');

		const [rows, first, found, exists, value, projected, projectedFirst] = await Promise.all([
			query.get(),
			query.first(),
			query.find(1),
			query.exists(),
			query.value('name'),
			projection.get(),
			projection.first(),
		]);

		expect({ rows, first, found, exists, value, projected, projectedFirst }).toEqual({
			rows: [],
			first: null,
			found: null,
			exists: false,
			value: null,
			projected: [],
			projectedFirst: null,
		});
		await expect(query.findOrFail(1)).rejects.toBeInstanceOf(RecordNotFoundError);
		expect((await query.paginate({ page: 1, perPage: 2 })).data).toEqual([]);
		const zeroSnapshot = query.first();

		query.limit(2);
		await expect(zeroSnapshot).resolves.toBeNull();
		expect(selects).toEqual([]);
		expect((await query.get()).map((row) => row.id)).toEqual([1, 2]);
	}));

test('table reads preserve zero even with a projection cap or eager loads', () =>
	populated(async (db, selects) => {
		const query = db.table(workspaces).orderBy({ id: 'asc' }).limit(0);

		const [rows, first, found, foundMany, exists, value, projected] = await Promise.all([
			query.get(),
			query.first(),
			query.findById(1),
			query.findByIds([1, 2]),
			query.exists(),
			query.value('name'),
			query.project(['name'], 1),
		]);

		expect({ rows, first, found, foundMany, exists, value, projected }).toEqual({
			rows: [],
			first: null,
			found: null,
			foundMany: [],
			exists: false,
			value: null,
			projected: [],
		});
		await expect(query.findByIdOrThrow(1, () => new Error('missing workspace'))).rejects.toThrow(
			'missing workspace',
		);
		expect((await query.cursorPaginate({ perPage: 2 })).data).toEqual([]);
		expect((await query.select(['id']).paginate({ page: 1, perPage: 2 })).meta.total).toBe(0);
		await expect(
			query.keysetPaginate({ perPage: 2, orderBy: [{ column: 'id', direction: 'asc' }] }),
		).rejects.toThrow('limited');
		const eager = query.withHasMany('projects', workspaceProjects, db.table(projects));

		expect(await eager.first()).toBeNull();
		expect(selects).toEqual([]);
		expect((await eager.limit(2).first())?.projects).toHaveLength(2);
		expect(await eager.get()).toHaveLength(2);
	}));

test('relationship terminals preserve zero without changing reusable relation builders', () =>
	populated(async (_db, selects) => {
		const workspace = await Workspace.findOrFail(1);

		const direct = workspace.projects().orderBy({ id: 'asc' });

		const through = workspace.tasks().orderBy({ id: 'asc' });

		expect((await direct.first())?.id).toBe(1);
		expect((await through.first())?.id).toBe(1);
		expect(await through.value('name')).toBe('routes');
		expect((await direct.get()).map((row) => row.id)).toEqual([1, 2]);
		expect((await through.get()).map((row) => row.id)).toEqual([1, 2]);
		selects.length = 0;

		direct.limit(0);
		through.limit(0);
		const [directFirst, directValue, throughFirst, throughValue] = await Promise.all([
			direct.first(),
			direct.value('name'),
			through.first(),
			through.value('name'),
		]);

		expect({ directFirst, directValue, throughFirst, throughValue }).toEqual({
			directFirst: null,
			directValue: null,
			throughFirst: null,
			throughValue: null,
		});
		expect(selects).toEqual([]);
		const eager = await Workspace.with('noProjects', 'noTasks').findOrFail(1);

		expect([eager.loaded('noProjects'), eager.loaded('noTasks')]).toEqual([[], []]);
		// Neither relation asks the database for rows it must not return.
		expect(selects).toHaveLength(1);
	}));

test('hasOne keeps a zero limit from the related model scope', () =>
	populated(async (_db, selects) => {
		const workspace = await Workspace.findOrFail(1);

		const relation = workspace.noFirstProject();

		selects.length = 0;
		const [found, first, scalar, values, eager] = await Promise.all([
			relation.get(),
			relation.first(),
			relation.value('name'),
			relation.pluck('name'),
			Workspace.with('noFirstProject').findOrFail(1),
		]);

		expect({ found, first, scalar, values, eager: eager.loaded('noFirstProject') }).toEqual({
			found: null,
			first: null,
			scalar: null,
			values: [],
			eager: undefined,
		});
		expect(selects).toHaveLength(1);
		expect(selects[0]).toContain('"zero_workspaces"');
	}));

test('offset pages preserve the query window and use its size for pagination metadata', () =>
	populated(async (db) => {
		const ordered = () => db.table(workspaces).orderBy({ id: 'asc' });

		const tablePage = await ordered().limit(1).paginate({ page: 1, perPage: 2 });

		expect(tablePage.data.map((row) => row.id)).toEqual([1]);
		expect(tablePage.meta).toEqual({ page: 1, per_page: 2, total: 1, last_page: 1 });

		const modelPage = await Workspace.query()
			.orderBy({ id: 'asc' })
			.offset(1)
			.paginate({ page: 1, perPage: 2 });

		expect(modelPage.data.map((row) => row.id)).toEqual([2]);
		expect(modelPage.meta.total).toBe(1);

		const query = ordered().offset(1).limit(2).select(['id']);

		expect(await query.paginate({ page: 1, perPage: 1 })).toEqual({
			data: [{ id: 2 }],
			meta: { page: 1, per_page: 1, total: 1, last_page: 1 },
		});
		expect(await query.paginate({ page: 2, perPage: 1 })).toEqual({
			data: [],
			meta: { page: 2, per_page: 1, total: 1, last_page: 1 },
		});
	}));

test('cursor pages cap the remaining query and ID chunks traverse the full window', () =>
	populated(async (db) => {
		const rows = db.table(workspaces);

		const capped = await rows.clone().limit(1).cursorPaginate({ perPage: 2 });

		expect(capped.data.map((row) => row.id)).toEqual([1]);
		expect(capped.meta).toEqual({
			per_page: 2,
			current_cursor: null,
			next_cursor: null,
			has_more: false,
		});
		const afterCursor = await rows.clone().limit(1).cursorPaginate({ perPage: 2, cursor: 1 });

		expect(afterCursor.data.map((row) => row.id)).toEqual([2]);
		expect(afterCursor.meta.current_cursor).toBe(1);

		const jobs = db.table(projects);

		await db.execute({
			text: "INSERT INTO zero_projects VALUES (3,1,'web'),(4,1,'docs'),(5,1,'test')",
			params: [],
		});
		const batches: number[][] = [];

		await jobs
			.offset(1)
			.limit(3)
			.chunkById(2, (batch) => {
				batches.push(batch.map((row) => row.id));
			});
		expect(batches).toEqual([[2, 3], [4]]);
	}));

test('empty offset pages validate locks before issuing a count and skip the row query', () =>
	populated(async (db, selects) => {
		const page = { page: 1, perPage: 1 };

		for (const offset of [0, 1, 2, 3]) {
			await expect(
				db.table(workspaces).offset(offset).lockForUpdate().paginate(page),
			).rejects.toThrow('explicit transaction');
		}

		expect(selects).toEqual([]);
		const empty = await db.table(workspaces).offset(2).paginate(page);

		expect(empty.data).toEqual([]);
		expect(empty.meta.total).toBe(0);
		expect(selects).toHaveLength(1);
		await expect(
			db
				.table(workspaces)
				.offset(3)
				.orderBy({ id: 'bad' as never })
				.paginate(page),
		).rejects.toThrow('direction');
		await db.transaction(async (tx) => {
			const locked = tx.table(workspaces).orderBy({ id: 'asc' }).lockForUpdate();

			expect((await locked.clone().offset(1).paginate(page)).data.map((row) => row.id)).toEqual([
				2,
			]);
			expect((await locked.offset(2).paginate(page)).data).toEqual([]);
		});
		await db.execute({ text: 'TRUNCATE zero_workspaces', params: [] });
		selects.length = 0;
		await expect(db.table(workspaces).sharedLock().paginate(page)).rejects.toThrow(
			'explicit transaction',
		);
		expect(selects).toEqual([]);
		expect((await db.table(workspaces).paginate(page)).data).toEqual([]);
		expect(selects).toHaveLength(1);
	}));
