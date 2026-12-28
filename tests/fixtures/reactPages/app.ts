/** A small application for the pages in `resources/js`, over PostgreSQL with row-level security. */
import { bootApplication, defineApplication } from '@getstrata/framework/application';
import { defineAuth } from '@getstrata/framework/auth';
import { ValidationError } from '@getstrata/framework/errors';
import { defineModel, field } from '@getstrata/framework/model';
import {
	type Context,
	defineRoutes,
	del,
	get,
	group,
	post,
	put,
	redirect,
	view,
} from '@getstrata/framework/routes';
import { rule, WebFormRequest } from '@getstrata/framework/validation';

import Create from './resources/js/pages/projects/create';
import Edit from './resources/js/pages/projects/edit';
import Index from './resources/js/pages/projects/index';
import Preferences from './resources/js/pages/projects/preferences';
import Settings from './resources/js/pages/projects/settings';

class User extends defineModel({
	table: 'users',
	fields: {
		id: field.number(),
		name: field.string(),
		email: field.string(),
		email_lookup: field.string(),
		password: field.string(),
		is_admin: field.boolean(),
		is_active: field.boolean(),
		auth_version: field.number(),
		tenant_id: field.number(),
		mfa_secret: field.nullable(field.string()),
		mfa_enabled: field.boolean(),
		mfa_recovery_codes: field.nullable(field.string()),
		mfa_last_totp_step: field.nullable(field.string()),
		session_valid_after: field.nullable(field.timestamp()),
		email_verified_at: field.nullable(field.timestamp()),
		created_at: field.timestamp(),
		updated_at: field.timestamp(),
	},
}) {
	static $fillable = ['name'] as const;
}

class Project extends defineModel({
	table: 'projects',
	fields: { id: field.number(), name: field.string(), cover: field.nullable(field.string()) },
}) {
	static $fillable = ['name', 'cover'] as const;
	static $timestamps = false;
}

class StoreProject extends WebFormRequest.rules({ name: [rule.required(), rule.string()] }) {}

class UpdateProject extends WebFormRequest.rules({
	name: [rule.required(), rule.string()],
	cover: [rule.file({ types: ['text/plain'], maxBytes: 1000 })],
}) {}

class UpdatePreferences extends WebFormRequest.rules({
	name: [rule.required(), rule.string()],
	visible: [rule.boolean()],
	colour: [rule.required(), rule.string()],
	cover: [rule.file({ types: ['text/plain'], maxBytes: 1000 })],
}) {}

const shown = (project: Project) => ({ id: project.get('id'), name: project.get('name') });

const found = async (id: string) => {
	const project = await Project.query()
		.where({ id: Number(id) })
		.first();

	if (!project) {
		throw new ValidationError('This project is gone.');
	}

	return project;
};

const projectRoutes = group(
	{ prefix: '/projects' },
	{
		index: get('/', async () => {
			const projects = await Project.query().get();

			return view(Index, { projects: projects.map(shown).sort((a, b) => a.id - b.id) });
		}),
		create: get('/create', () => view(Create, {})),
		store: post(
			'/',
			async ({ input }: Context<{ input: typeof StoreProject }>) => {
				await Project.create({ name: input.name, cover: null });

				// After the write: a refusal takes the row back with it.
				if (input.name === 'rollback') {
					throw new ValidationError('The given data was invalid.', { name: ['Not that name.'] });
				}

				return redirect('/projects');
			},
			{ input: StoreProject },
		),
		edit: get('/:project/edit', async ({ params }) =>
			view(Edit, { project: shown(await found(params.project)) }),
		),
		settings: get('/:project/settings', async ({ params }) =>
			view(Settings, { project: shown(await found(params.project)) }),
		),
		update: put(
			'/:project',
			async ({
				input,
				params,
			}: Context<{ params: { project: string }; input: typeof UpdateProject }>) => {
				const project = await found(params.project);

				await project.update({
					name: input.name,
					...(input.cover ? { cover: await input.cover.text() } : {}),
				});

				return redirect('/projects');
			},
			{ input: UpdateProject },
		),
		preferencesForm: get('/:project/preferences', async ({ params }) =>
			view(Preferences, { project: shown(await found(params.project)) }),
		),
		// The row keeps what was received, so that a test can read it back.
		preferences: put(
			'/:project/preferences',
			async ({
				input,
				params,
			}: Context<{ params: { project: string }; input: typeof UpdatePreferences }>) => {
				const project = await found(params.project);

				await project.update({
					name: `${input.name} ${input.colour} ${input.visible ? 'shown' : 'hidden'}`,
					...(input.cover ? { cover: await input.cover.text() } : {}),
				});

				return redirect('/projects');
			},
			{ input: UpdatePreferences },
		),
		destroy: del('/:project', async ({ params }) => {
			const project = await found(params.project);

			if (project.get('name') === 'locked') {
				throw new ValidationError('A locked project stays.');
			}

			await project.delete();

			return redirect('/projects');
		}),
	},
);

const web = defineRoutes({ projects: projectRoutes });

/** The server a test talks to; its database has a `projects` table with row-level security. */
async function startPagesApp(
	environment: Record<string, string>,
	{ root, port }: { root: string; port: number },
) {
	const app = defineApplication({
		name: 'pages',
		frontend: 'react',
		tenancy: 'rls',
		routes: { api: defineRoutes({}), web },
		auth: defineAuth({
			model: User,
			guards: ['session'],
			registration: false,
			emailVerification: false,
		}),
		register: {
			models: [User, Project],
			policies: [],
			jobs: [],
			providers: [],
			modules: [],
			listeners: [],
			observers: [],
			schedule() {},
			languages: [],
		},
	});

	// `root` holds this fixture's `resources`, linked, and the migrations of the test.
	return bootApplication(app, {
		root,
		mode: 'http',
		migrate: true,
		environment: { ...environment, PORT: String(port) },
	});
}

export { startPagesApp, web };
