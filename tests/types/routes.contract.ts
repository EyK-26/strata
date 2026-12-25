/** Compile-time contract of `@getstrata/bootstrap/routes`; checked by `bun run check`. */
import { expectTypeOf } from 'bun:test';

import type { AppModule } from '@getstrata/bootstrap/contracts';
import {
	type Context,
	defineRoutes,
	del,
	get,
	group,
	match,
	post,
	redirect,
	resource,
	view,
} from '@getstrata/bootstrap/routes';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import { Policy, recordPolicy } from '@getstrata/core/auth/policy';
import { defineModel, field } from '@getstrata/core/database/model';
import { FormRequest } from '@getstrata/core/http/formRequest';
import type { PaginationQuery } from '@getstrata/core/http/pagination';
import { defineJsonResource } from '@getstrata/core/http/resources';
import { required, stringRule } from '@getstrata/core/validation/rules';

import type { UrlOf } from '../../src/bootstrap/router/types';

class Project extends defineModel({
	table: 'projects',
	fields: { id: field.number(), name: field.string() },
}) {}

class Task extends defineModel({
	table: 'tasks',
	fields: { id: field.number(), done: field.boolean() },
}) {}

class StoreProject extends FormRequest.rules({ name: [required(), stringRule()] }) {}

class UpdateProject extends FormRequest.rules({ title: [required(), stringRule()] }) {}

const projectResource = defineJsonResource<Project>()({
	id: { schema: { type: 'integer' }, read: (project) => project.get('id') },
});

class ProjectController {
	index({ page }: Context) {
		return Project.query().paginate(page);
	}
	store({ input }: Context<{ input: typeof StoreProject }>) {
		expectTypeOf(input.name).toEqualTypeOf<string>();
		// @ts-expect-error Not a field of the request class.
		input.title;

		return Project.create(input);
	}
	show({ record, params, user, visitor }: Context<{ record: Project }>) {
		expectTypeOf(params).toEqualTypeOf<Readonly<Record<string, string>>>();
		expectTypeOf(user).toEqualTypeOf<AuthUser>();
		expectTypeOf(visitor).toEqualTypeOf<AuthUser | null>();

		return record;
	}
	update({ record }: Context<{ record: Project; input: typeof UpdateProject }>) {
		return record;
	}
	async destroy({ record }: Context<{ record: Project }>) {
		await record.delete();
	}
}

const options = {
	model: Project,
	input: { store: StoreProject, update: UpdateProject },
	output: projectResource,
} as const;

export const resources = defineRoutes({
	projects: resource('/projects', ProjectController, options),
	narrowed: resource('/narrowed', ProjectController, { model: Project, only: ['show'] }),
});

// Only the selected actions are required.
class Reader {
	show({ record }: Context<{ record: Project }>) {
		return record;
	}
}

export const readOnly = resource('/read', Reader, { model: Project, only: ['show'] });

// @ts-expect-error The default actions need index, store, update and destroy too.
export const missingActions = resource('/read', Reader, { model: Project });

// @ts-expect-error `record` of another model.
export const wrongModel = resource('/read', Reader, { model: Task, only: ['show'] });

// @ts-expect-error `store` expects the values of its own request class.
export const wrongInput = resource('/projects', ProjectController, {
	...options,
	input: { store: UpdateProject, update: UpdateProject },
});

// @ts-expect-error `update` declares an input the route does not provide.
export const missingInput = resource('/projects', ProjectController, {
	model: Project,
	input: { store: StoreProject },
});

export const misspelledResource = resource('/projects', ProjectController, {
	...options,
	// @ts-expect-error Misspelled resource option.
	abilties: false,
});

class ProjectPolicy extends Policy {
	override update(_user: AuthUser | null, _project: Project) {
		return true;
	}
}

function Home(_props: { name: string | undefined }) {
	return null;
}

class Pages {
	home({ visitor }: Context) {
		return view(Home, { name: visitor?.name });
	}
	account({ user }: Context) {
		return user.id;
	}
	year({ params }: Context<{ params: { year: string } }>) {
		return params.year;
	}
	create({ input }: Context<{ input: typeof StoreProject }>) {
		return redirect(`/projects/${input.name}`);
	}
	one({ record }: Context<{ record: Project }>) {
		return record;
	}
}

export const home = get('/', [Pages, 'home']);

export const account = get('/account', [Pages, 'account'], { auth: 'required' });

export const verified = get('/verified', [Pages, 'account'], { auth: 'verified' });

export const scoped = get('/scoped', [Pages, 'account'], { ability: 'reports:read' });

export const year = get('/reports/:year', [Pages, 'year']);

export const create = post('/projects', [Pages, 'create'], { input: StoreProject });

export const bound = get('/projects/:id/export', [Pages, 'one'], {
	model: Project,
	policy: { resource: 'projects', action: 'view' },
});

// @ts-expect-error No method has this name.
export const wrongMethod = get('/', [Pages, 'hom']);

// @ts-expect-error The path has no `year` parameter.
export const noParam = get('/reports/:month', [Pages, 'year']);

// @ts-expect-error The method needs a validated input.
export const noInput = post('/projects', [Pages, 'create']);

// @ts-expect-error The input of another class.
export const otherInput = post('/projects', [Pages, 'create'], { input: UpdateProject });

// @ts-expect-error The method needs a bound record.
export const noRecord = get('/projects/:id', [Pages, 'one']);

// @ts-expect-error Misspelled option.
export const misspelled = get('/', [Pages, 'home'], { athu: 'required' });

export const inline = post(
	'/teams/:team/tasks/:task',
	({ params, input, user, record, page, parent }) => {
		expectTypeOf(params).toEqualTypeOf<Readonly<Record<'team' | 'task', string>>>();
		expectTypeOf(input.name).toEqualTypeOf<string>();
		expectTypeOf(user).toEqualTypeOf<AuthUser>();
		expectTypeOf(record).toEqualTypeOf<undefined>();
		expectTypeOf(parent).toEqualTypeOf<undefined>();
		expectTypeOf(page).toEqualTypeOf<PaginationQuery>();

		// @ts-expect-error Not a parameter of this path.
		return params.other;
	},
	{ input: StoreProject, auth: 'required' },
);

export const inlineBare = del('/tasks/:task', ({ user, visitor, authorize }) => {
	expectTypeOf(user).toEqualTypeOf<AuthUser>();
	expectTypeOf(visitor).toEqualTypeOf<AuthUser | null>();
	expectTypeOf(authorize).toEqualTypeOf<
		(resource: string, action: string, record?: unknown) => Promise<void>
	>();
});

export const inlineRecord = match(
	['PUT', 'PATCH'],
	'/projects/:id',
	({ record }) => {
		expectTypeOf(record).toEqualTypeOf<Project>();

		return record;
	},
	{ model: Project, policy: recordPolicy(ProjectPolicy, 'update') },
);

const taskResource = defineJsonResource<Task>()({
	id: { schema: { type: 'integer' }, read: (task) => task.get('id') },
});

export const fits = get('/projects/:id', () => 1, {
	model: Project,
	policy: { resource: 'projects', action: 'view' },
	output: projectResource,
});

export const misfit = get('/projects/:id/x', () => 1, {
	model: Project,
	policy: { resource: 'projects', action: 'view' },
	// @ts-expect-error The resource of another model.
	output: taskResource,
});

export const misfitResource = resource('/projects', ProjectController, {
	...options,
	// @ts-expect-error The resource of another model.
	output: taskResource,
});

// Nested resources bind their parent, and extra routes take the resource's record.
class TaskController {
	index({ parent, page }: Context<{ parent: Project }>) {
		expectTypeOf(parent).toEqualTypeOf<Project>();

		return Task.query()
			.where({ id: parent.get('id') })
			.paginate(page);
	}
	store({ parent, params }: Context<{ parent: Project; params: { project: string } }>) {
		return { parent, params };
	}
	show({
		record,
		parent,
		params,
	}: Context<{ record: Task; parent: Project; params: { project: string; id: string } }>) {
		return { record, parent, params };
	}
	update({ record }: Context<{ record: Task }>) {
		return record;
	}
	async destroy({ record }: Context<{ record: Task }>) {
		await record.delete();
	}
	toggle({ record, params }: Context<{ record: Task; params: { project: string; id: string } }>) {
		return { record, params };
	}
	stats({ parent }: Context<{ parent: Project }>) {
		return parent;
	}
}

export const nested = defineRoutes({
	tasks: resource('/projects/:project/tasks', TaskController, {
		model: Task,
		parent: Project,
		routes: {
			toggle: post('/:id/toggle', 'toggle'),
			stats: get('/stats', 'stats'),
		},
	}),
});

export const column = resource('/projects/:project/tasks', TaskController, {
	model: Task,
	parent: { model: Project, column: 'id' },
});

// @ts-expect-error `parent` of another model.
export const otherParent = resource('/tasks/:task/tasks', TaskController, {
	model: Task,
	parent: Task,
});

// @ts-expect-error A resource without a parent provides none.
export const noParent = resource('/tasks', TaskController, { model: Task });

class Archiver extends ProjectController {
	archive({ record }: Context<{ record: Task }>) {
		return record;
	}
}

// @ts-expect-error An extra route's method takes the resource's record.
export const extraRecord = resource('/projects', Archiver, {
	...options,
	routes: { archive: post('/:id/archive', 'archive') },
});

// URL names and parameters are checked, through groups and resources.
export const named = defineRoutes({
	home: get('/', [Pages, 'home']),
	reports: group(
		{ prefix: '/reports', auth: 'verified' },
		{
			show: get('/:year', [Pages, 'year']),
			archive: group({ prefix: '/archive' }, { index: get('/all', () => 1) }),
		},
	),
	projects: resource('/projects', ProjectController, options),
});

declare const url: UrlOf<{ web: typeof named; api: typeof nested }>;

url('home');
url('reports.show', { year: 2026 });
url('reports.archive.index');
url('projects.index');
url('projects.show', { id: 5 });
url('api.tasks.index', { project: 1 });
url('api.tasks.show', { project: 1, id: 2 });
url('api.tasks.toggle', { project: 1, id: 2 });
url('api.tasks.stats', { project: 1 });
// @ts-expect-error Unknown name.
url('reports.list');
// @ts-expect-error Missing parameters.
url('projects.show');
// @ts-expect-error The parent's parameter is needed too.
url('api.tasks.show', { id: 2 });
// @ts-expect-error Unknown parameter.
url('reports.show', { month: 1 });
// @ts-expect-error A static path takes no parameters.
url('home', { year: 1 });
// @ts-expect-error This controller has no create form.
url('projects.create');

// Without a registry, names are plain strings.
declare const anything: UrlOf<Record<never, never>>;

anything('whatever', { id: 1 });

// A module takes route sets as values.
export const module: AppModule = { name: 'projects', routes: named, webRoutes: named };

// A misspelled key is named by its own error, at every level of a resource.
export const misspelledOption = resource('/projects', ProjectController, {
	...options,
	// @ts-expect-error unknown option "abilites"
	abilites: false,
});

export const misspelledAction = resource('/projects', ProjectController, {
	...options,
	// @ts-expect-error unknown option "amdin"
	actions: { update: { amdin: true } },
});

export const misspelledActionName = resource('/projects', ProjectController, {
	...options,
	// @ts-expect-error unknown option "updat"
	actions: { updat: { admin: true } },
});

export const misspelledInput = resource('/projects', ProjectController, {
	...options,
	// @ts-expect-error unknown option "stor"
	input: { ...options.input, stor: StoreProject },
});

// The output of an extra member route serializes the resource's model.
export const misfitExtra = resource('/projects', ProjectController, {
	...options,
	// @ts-expect-error The resource of another model.
	routes: { show2: post('/:id/again', 'show', { output: taskResource }) },
});

export const fittingExtra = resource('/projects', ProjectController, {
	...options,
	routes: {
		again: post('/:id/again', 'show', { output: projectResource }),
		count: get('/count', 'index', { output: taskResource }),
	},
});
