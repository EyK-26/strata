import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { SQL } from 'bun';

import { defineRoutes, get, post } from '#bootstrap/routes';
import { Policy } from '#core/auth/policy';

import {
	bootApplication,
	buildApplication,
	defineApplication,
} from '../../src/bootstrap/application';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';

const repository = resolve(import.meta.dir, '../..');

test('an application without auth migrates and serves anonymous visitors', async () => {
	const seen: unknown[] = [];

	class NotePolicy extends Policy {
		static readonly resource = 'notes';

		override viewAny(user: unknown) {
			seen.push(user);

			return true;
		}
	}

	const app = defineApplication({
		name: 'open',
		routes: {
			api: defineRoutes({
				list: get('/notes', () => ({ notes: [] }), {
					policy: { resource: 'notes', action: 'viewAny' },
				}),
				add: post('/notes', () => new Response('added', { status: 201 })),
			}),
		},
		register: {
			models: [],
			policies: [NotePolicy],
			listeners: [],
			observers: [],
			providers: [],
			jobs: [],
			modules: [],
			commands: [],
			languages: [],
			// Awaited: a task added after a pause is scheduled like any other.
			schedule: async (tasks) => {
				await Bun.sleep(1);
				tasks.command('0 * * * *', 'later', () => {});
			},
		},
	});

	const database = await createIsolatedPostgres('no_auth');

	const root = await mkdtemp(join(repository, 'node_modules/.cache/strata-no-auth-'));

	const roles: string[] = [];

	let admin: SQL | undefined;

	const warnings = spyOn(console, 'warn').mockImplementation(() => {});

	try {
		await mkdir(join(root, 'src/db/migrations'), { recursive: true });
		await writeFile(
			join(root, 'src/db/migrations/0001_framework.ts'),
			`import { createFrameworkSchemaMigration } from '#core/database/migrations/runner';
export default createFrameworkSchemaMigration('0001_framework');
`,
		);

		admin = new SQL(database.url);

		// Logins whose passwords no generator published, as a deployment has.
		const login = async (kind: 'migrator' | 'runtime', attributes: string) => {
			const url = new URL(database.url);

			url.username = `no_auth_${kind}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
			url.password = crypto.randomUUID();
			roles.push(url.username);
			await admin?.unsafe(
				`CREATE ROLE ${url.username} LOGIN ${attributes} PASSWORD '${url.password}'`,
			);

			return url.href;
		};

		// `migrate` in a deployment has the database URLs and nothing else.
		const urls = {
			APP_ENV: 'production',
			DATABASE_URL: await login('runtime', ''),
			MIGRATION_DATABASE_URL: await login('migrator', 'SUPERUSER'),
		};

		const { migrations } = await buildApplication(app, { root });

		expect(await migrations.migrate(urls)).toBe(1);

		const serving = {
			...urls,
			MIGRATION_DATABASE_URL: undefined,
			APP_URL: 'https://open.example.test',
			PORT: '0',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			STORAGE_DRIVER: 'local',
			MAIL_DRIVER: 'log',
			MAIL_ALLOW_LOG_IN_PRODUCTION: 'true',
		};

		const command = await bootApplication(app, { root, environment: serving });

		expect((await command.schedule()).tasksList().map((task) => task.name)).toContain('later');
		await command.context.dispose();

		const started = await bootApplication(app, { root, mode: 'http', environment: serving });

		try {
			const url = `http://127.0.0.1:${started.server.port}/api/v1/notes`;

			const listed = await fetch(url, { headers: { cookie: 'strata_session=forged' } });

			expect(listed.status).toBe(200);
			expect(seen).toEqual([null]);

			// No cookie signs anyone in, so a write needs no CSRF token.
			expect((await fetch(url, { method: 'POST' })).status).toBe(201);
		} finally {
			await started.context.dispose();
		}
	} finally {
		warnings.mockRestore();
		await rm(root, { recursive: true, force: true });
		await admin?.close();
		await database.drop();

		const control = new SQL(process.env.MIGRATION_DATABASE_URL ?? database.url);

		for (const role of roles) {
			await control.unsafe(`DROP ROLE IF EXISTS ${role}`);
		}

		await control.close();
	}
}, 60_000);
