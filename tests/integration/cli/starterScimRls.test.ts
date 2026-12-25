import { afterEach, expect } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BootstrappedApp } from '@getstrata/bootstrap/application';
import { hashPassword } from '@getstrata/core/auth/password';
import type {
	ExecutionPersistence,
	ScopedPolicy,
	SelectedSession,
} from '@getstrata/core/contracts/persistence';
import type { Model } from '@getstrata/core/database/model';
import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { loadGeneratedApp } from '../../../scripts/generated-app';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { encryptionKeyring } from '../../helpers/encryptionKeyring.ts';
import { bootOnFreePort } from '../../helpers/freePort.ts';
import { postgresAdminTest } from '../../helpers/infrastructure';
import { createOperationsRole } from '../../helpers/operationsRole';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';
import { installGeneratedAppDependencies, repoRoot } from '../../unit/cli/helpers';

type FixtureUserRow = Record<string, unknown> & {
	id: number;
	name: string;
	email: string;
	password: string;
};

async function installObserverFixture(app: string): Promise<void> {
	const path = join(app, 'src/models/User.ts');

	let source = await readFile(path, 'utf8');

	source =
		'import {createServiceToken} from "@getstrata/core/contracts/token";\nimport {valueService} from "@getstrata/core/contracts/services";\nimport type {ModelObserver} from "@getstrata/core/database/definitions";\n' +
		source;
	source = source.replace(
		/class User extends (defineAccountModel\(\{.*?\}\)) \{\}/s,
		'const FixtureObserver=createServiceToken<ModelObserver<User>>("fixture.user.observer");\nexport function fixtureObserverService(observer:ModelObserver<User>){return valueService(FixtureObserver,observer); }\nclass User extends $1 {\n  static $observers = [FixtureObserver];\n}',
	);

	if (
		!source.includes('const FixtureObserver=') ||
		!source.includes('static $observers = [FixtureObserver]')
	) {
		throw new Error('Generated observer fixture did not match the User model class.');
	}

	await writeFile(path, source);
}

const original = { ...process.env };

afterEach(() => {
	process.chdir(repoRoot);
	for (const key of Object.keys(process.env)) {
		if (!(key in original)) {
			delete process.env[key];
		}
	}

	Object.assign(process.env, original);
});

postgresAdminTest(
	'generated SCIM mutation rejection and observer rollback preserve restricted Postgres tenant isolation',
	async () => {
		const adminSource = original.MIGRATION_DATABASE_URL;

		const runtimeSource = original.RLS_TEST_DATABASE_URL ?? original.APP_DATABASE_URL;

		if (!adminSource || !runtimeSource) {
			throw new Error('Dedicated Postgres roles required.');
		}

		const root = await mkdtemp(join(tmpdir(), 'strata-scim-rls-'));

		const name = `scim_${crypto.randomUUID().replaceAll('-', '')}`;

		const control = new SQL(postgresUrlOptions(adminSource));

		let created = false;

		let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

		let closeApp = async () => {};

		try {
			const app = join(root, 'app');

			const flags = parseFixtureArgs([
				'app',
				'--frontend=api',
				'--tenancy=rls',
				'--auth=cookie-token',
				'--scim',
				'--yes',
			]);

			generateProject({
				projectName: 'app',
				targetDir: app,
				layers: fixtureLayers(flags),
				templateRoot: resolveTemplateRoot(),
			});
			await installObserverFixture(app);
			const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

			for (const part of ['core', 'bootstrap', 'cli']) {
				pkg.dependencies[`@getstrata/${part}`] =
					`file:${join(repoRoot, `packages/strata-${part}`)}`;
			}

			await writeFile(join(app, 'package.json'), JSON.stringify(pkg));
			installGeneratedAppDependencies(app);
			await control.unsafe(`CREATE DATABASE ${name}`);
			created = true;
			const adminUrl = new URL(adminSource),
				runtimeUrl = new URL(runtimeSource);

			adminUrl.pathname = runtimeUrl.pathname = `/${name}`;
			operations = await createOperationsRole(adminUrl.href);
			process.chdir(app);
			Object.assign(process.env, {
				DATABASE_URL: runtimeUrl.href,
				APP_DATABASE_URL: runtimeUrl.href,
				MIGRATION_DATABASE_URL: adminUrl.href,
				OPERATIONS_DATABASE_URL: operations.url,
				APP_ENV: 'local',
				FRONTEND_MODE: 'api',
				TENANCY_DRIVER: 'rls',
				AUTH_DEV_HEADERS: 'false',
				SESSION_SECRET: 'dev-scim-rls-secret-at-least-32-characters',
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				FEATURE_FIELD_ENCRYPTION: 'false',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				MAIL_DRIVER: 'log',
				REDIS_URL: '',
				SCIM_BEARER_TOKEN: '',
				SCIM_TENANT_TOKENS: '1:fixture-one,2:fixture-two',
			});
			const { boot: bootGenerated } = await loadGeneratedApp(app);

			const { User, fixtureObserverService } = await import(join(app, 'src/models/User.ts'));

			let rejectUpdate = false;

			let observedUserId: number | undefined;

			const observer = fixtureObserverService({
				updated(model: { get(key: string): unknown }) {
					if (rejectUpdate && model.get('id') === observedUserId) {
						throw new Error('injected SCIM observer failure');
					}
				},
			});

			const { value: boot } = await bootOnFreePort(async (port) =>
				bootGenerated({
					migrate: true,
					mode: 'http',
					server: { port, native: { hostname: '127.0.0.1' } },
					services: [observer],
				}),
			);

			let command: BootstrappedApp | undefined;

			let invokeFixture = boot.invoke;

			closeApp = async () => {
				await command?.context.dispose();
				await boot.context.dispose();
			};
			const selectedUsers = (database: SelectedSession) =>
				database.model<FixtureUserRow, 'id', Model<FixtureUserRow, 'id'>>(User);

			const run = <T>(
				work: (database: SelectedSession, policy: ScopedPolicy) => T | Promise<T>,
			): Promise<T> =>
				invokeFixture(
					{ kind: 'command', actor: { kind: 'system', policy: 'fixture.scim-admin' } },
					({ database, policy }: ExecutionPersistence) => work(database, policy),
				);

			const server = boot.server;

			if (!server) {
				throw new Error('Expected owned HTTP server');
			}

			const origin = `http://127.0.0.1:${server.port}`;

			try {
				expect(boot.operations).toBeUndefined();
				command = await bootGenerated({ migrate: false, mode: 'command', services: [observer] });

				if (!command?.operations) {
					throw new Error('Missing fixture operations invocation.');
				}

				invokeFixture = command.operations;
				const [role] = await boot.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'fixture.scim-main-role' } },
					({ database }: ExecutionPersistence) =>
						database.execute<{ rolsuper: boolean; rolbypassrls: boolean }>({
							text: 'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
							params: [],
						}),
				);

				if (!role) {
					throw new Error('Missing restricted fixture role');
				}

				expect(role.rolsuper).toBe(false);
				expect(role.rolbypassrls).toBe(false);
				const password = await hashPassword('Initial!Password123');

				const neighbor = await run(async (database) => {
					await database.execute({
						text: "INSERT INTO tenant (slug) VALUES ('first'), ('second')",
						params: [],
					});

					return selectedUsers(database).create(
						{ name: 'Neighbor' },
						{
							email: 'scim-neighbor@example.test',
							email_lookup: 'scim-neighbor@example.test',
							password,
							is_admin: false,
							tenant_id: 1,
						},
					);
				});

				async function request(token: string, path: string, method = 'GET', payload?: unknown) {
					const response = await fetch(`${origin}/scim/v2/${path}`, {
						method,
						headers: { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' },
						body: payload === undefined ? undefined : JSON.stringify(payload),
					});

					const body: unknown = await response.json();

					if (!body || typeof body !== 'object' || Array.isArray(body)) {
						throw new Error('Expected SCIM object.');
					}

					return { status: response.status, body: body as Record<string, unknown> };
				}

				const schema = 'urn:ietf:params:scim:schemas:core:2.0:User';

				const created = await request('fixture-two', 'Users', 'POST', {
					schemas: [schema],
					userName: 'scim-target',
					externalId: 'target-ref',
					emails: [{ value: 'scim-target@example.test', primary: true, type: 'work' }],
					displayName: 'Original',
				});

				expect(created.status).toBe(201);
				const id = String(created.body.id);

				const databaseId = await run(async (database) => {
					const [managed] = await database.execute<{ user_id: number }>({
						text: 'SELECT user_id FROM auth_scim_profiles WHERE id = $1 AND tenant_id = 2',
						params: [id],
					});

					if (!managed) {
						throw new Error('Missing provisioned account');
					}

					return managed.user_id;
				});

				observedUserId = databaseId;

				const patch = (Operations: unknown) => ({
					schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
					Operations,
				});

				for (const body of [
					patch([{ op: 'replace', path: 'active', value: '0' }]),
					patch([
						{ op: 'replace', path: 'displayName', value: 'Partial' },
						{ op: 'remove', path: 'active' },
					]),
				]) {
					const result = await request('fixture-two', `Users/${id}`, 'PATCH', body);

					expect(result.status).toBe(400);
					expect(result.body.status).toBe('400');
					expect(
						(await run((database) => selectedUsers(database).findOrFail(databaseId))).get('name'),
					).toBe('Original');
				}

				for (const method of ['POST', 'PUT']) {
					expect(
						(
							await request('fixture-two', method === 'POST' ? 'Users' : `Users/${id}`, method, {
								schemas: [schema],
								userName: 'inactive@example.test',
								displayName: 'Inactive',
								active: 'invalid',
							})
						).status,
					).toBe(400);
				}

				rejectUpdate = true;
				try {
					expect(
						(
							await request(
								'fixture-two',
								`Users/${id}`,
								'PATCH',
								patch([{ op: 'replace', path: 'displayName', value: 'Rollback' }]),
							)
						).status,
					).toBe(503);
				} finally {
					rejectUpdate = false;
				}
				expect(
					(await run((database) => selectedUsers(database).findOrFail(databaseId))).get('name'),
				).toBe('Original');
				const changed = await request(
					'fixture-two',
					`Users/${id}`,
					'PATCH',
					patch([{ op: 'replace', path: 'displayName', value: 'Updated' }]),
				);

				expect(changed.status).toBe(200);
				expect(changed.body.displayName).toBe('Updated');
				for (let round = 0; round < 2; round++) {
					expect((await request('fixture-one', `Users/${id}`)).status).toBe(404);
					expect((await request('fixture-two', `Users/${neighbor.get('id')}`)).status).toBe(404);
					expect((await request('fixture-two', `Users/${id}`)).status).toBe(200);
				}

				await run(async (database) => {
					expect((await selectedUsers(database).findOrFail(neighbor.get('id'))).get('name')).toBe(
						'Neighbor',
					);
					expect(
						await selectedUsers(database).where({ email: 'inactive@example.test' }).count(),
					).toBe(0);
					expect((await selectedUsers(database).findOrFail(databaseId)).get('password')).toBe('');
				});
			} finally {
				await closeApp();
			}
		} finally {
			await closeApp();
			process.chdir(repoRoot);

			if (created) {
				await control.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
			}

			await operations?.drop();
			await control.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);
