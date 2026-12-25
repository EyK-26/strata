/**
 * Under row-level security a signed-in identity reaches a workspace's routes only as its member,
 * whatever it signed in with and whether or not `workspaceGrants` adds abilities.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { defineRoutes, get, post } from '@getstrata/bootstrap/routes';
import { currentAuthUser } from '@getstrata/core/auth/authContext';
import { SQL } from 'bun';

import { buildApplication, defineApplication } from '../../src/bootstrap/application';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { type TestCalls, type TestHarness, useApplication } from '../../src/bootstrap/testing';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { User } from '../helpers/accountFlowFixture';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { ACCOUNT_PAGE_FILES, pageRoot } from '../helpers/pageRoot';
import { writeSourceTsconfig } from '../helpers/sourceTsconfig';

/** Who the request runs as, read from what the handler was given. */
const who = () => {
	const user = currentAuthUser();

	return Response.json({ user: user ? Number(user.id) : null });
};

function definition(workspaceGrants?: { owner: string[]; admin: string[]; member: string[] }) {
	return defineApplication({
		name: 'workspace-access',
		frontend: 'react',
		tenancy: 'rls',
		webhooks: true,
		auth: defineAuth({
			model: User,
			guards: ['session', 'api'],
			registration: true,
			...(workspaceGrants ? { workspaceGrants } : {}),
		} as never),
		tenants: { publicHost: async () => 1 },
		routes: {
			api: defineRoutes({
				notes: get('/notes', who, { auth: 'required' }),
				write: post('/notes', who, { auth: 'required' }),
				open: get('/open', who),
			}),
			web: defineRoutes({
				page: get('/pages/notes', who, { auth: 'required' }),
				front: get('/pages/open', who),
			}),
		},
		register: {
			models: [],
			policies: [],
			jobs: [],
			listeners: [],
			providers: [],
			modules: [
				{
					name: 'ledger',
					abilities: { member: ['ledger:read'], workspace: { admin: ['ledger:close'] } },
					routes: defineRoutes({
						ledger: get('/ledger', who, { auth: 'required' }),
						read: get('/ledger/read', who, { ability: 'ledger:read' }),
						close: get('/ledger/close', who, { ability: 'ledger:close' }),
					}),
				},
			],
			schedule: () => {},
		},
	});
}

const suffix = crypto.randomUUID().slice(0, 8);

const name = `strata_access_test_${suffix}`;

const owner = `strata_access_owner_${suffix}`;

const runtime = `strata_access_app_${suffix}`;

const operator = `strata_access_ops_${suffix}`;

const password = `Access-${crypto.randomUUID()}`;

const server = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

const url = (role: string) => {
	const target = new URL(server);

	target.username = role;
	target.password = password;
	target.pathname = `/${name}`;

	return target.href;
};

const environment = {
	APP_ENV: 'test',
	OTEL_SDK_DISABLED: 'true',
	SESSION_SECRET: 's'.repeat(48),
	TOKEN_HASH_PEPPER: 'p'.repeat(48),
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	AUTH_BASIC_ENABLED: 'true',
	TEST_DATABASE_URL: url(runtime),
	TEST_MIGRATION_DATABASE_URL: url(owner),
	TEST_OPERATIONS_DATABASE_URL: url(operator),
};

const root = await pageRoot(ACCOUNT_PAGE_FILES);

/** As the server's superuser, in the database the application under test runs on. */
async function administer(app: TestHarness, statement: string, params: unknown[] = []) {
	const target = new URL(server);

	target.pathname = new URL(app.environment.TEST_DATABASE_URL ?? '').pathname;

	const sql = new SQL({ ...postgresUrlOptions(target.href), max: 1 });

	try {
		await sql.unsafe(statement, params);
	} finally {
		await sql.close();
	}
}

async function asServer(statements: readonly string[]) {
	const sql = new SQL({ ...postgresUrlOptions(server.href), max: 1 });

	try {
		for (const statement of statements) {
			await sql.unsafe(statement);
		}
	} finally {
		await sql.close();
	}
}

beforeAll(async () => {
	await mkdir(join(root, 'src/db/migrations'), { recursive: true });
	await writeFile(join(root, 'src/app.ts'), '');
	await writeSourceTsconfig(join(root, 'tsconfig.json'));
	await writeFile(
		join(root, 'src/db/migrations/0001_framework.ts'),
		`import { createFrameworkSchemaMigration } from '@getstrata/core/database/migrations';
export default createFrameworkSchemaMigration('0001_framework', { rls: true });
`,
	);
	await writeFile(
		join(root, 'src/db/migrations/0002_account_schema.ts'),
		`import { createAccountSchemaMigration } from '@getstrata/bootstrap/auth/accountSchema';
export default createAccountSchemaMigration('0002_account_schema', { rls: true });
`,
	);
	await writeFile(
		join(root, 'src/db/migrations/0003_webhooks_schema.ts'),
		`import { createWebhooksSchemaMigration } from '@getstrata/bootstrap/integrations/schema';
export default createWebhooksSchemaMigration('0003_webhooks_schema', { rls: true });
`,
	);
	await asServer([
		`CREATE ROLE ${owner} LOGIN CREATEDB PASSWORD '${password}'`,
		`CREATE ROLE ${runtime} LOGIN PASSWORD '${password}'`,
		`CREATE ROLE ${operator} LOGIN BYPASSRLS PASSWORD '${password}'`,
		`CREATE DATABASE ${name} OWNER ${owner}`,
	]);

	const granted = new SQL({ ...postgresUrlOptions(url(owner)), max: 1 });

	try {
		// What provisioning gives the roles; the migrations grant the runtime its tables.
		await granted.unsafe(`GRANT USAGE ON SCHEMA public TO ${runtime}, ${operator}`);
		await granted.unsafe(
			`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${operator}`,
		);
		await granted.unsafe(
			`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${operator}`,
		);
	} finally {
		await granted.close();
	}
});

afterAll(async () => {
	const sql = new SQL({ ...postgresUrlOptions(server.href), max: 1 });

	try {
		const copies = await sql.unsafe<{ datname: string }[]>(
			'SELECT datname FROM pg_database WHERE starts_with(datname, $1)',
			[name],
		);

		for (const { datname } of copies) {
			await sql.unsafe(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
		}
	} finally {
		await sql.close();
	}

	await asServer([`DROP ROLE ${runtime}`, `DROP ROLE ${operator}`, `DROP ROLE ${owner}`]);
	await rm(root, { recursive: true, force: true });
});

const STATES = ['member', 'admin', 'outsider', 'suspended'] as const;

describe.each([
	['without workspaceGrants', undefined],
	['with workspaceGrants', { owner: [], admin: ['extra:read'], member: [] }],
])('%s', (_label, grants) => {
	const app = useApplication({ app: definition(grants), root, environment });

	test('workspace routes admit members alone', async () => {
		const elsewhere = await app.workspace();

		const people: Record<
			string,
			{ id: number; session: TestCalls; token: TestCalls; basic: TestCalls }
		> = {};

		for (const state of STATES) {
			const account = await app.user({ password, role: state === 'admin' ? 'admin' : 'member' });

			const session = app.actingAs(account);

			const token = app.actingAs(account, {
				abilities: state === 'admin' ? ['ledger:read', 'ledger:close'] : ['ledger:read'],
			});

			const authorization = `Basic ${btoa(`${account.email}:${password}`)}`;

			// Both credentials are issued now, to a member; membership is what each request is judged by.
			(await session.get('/api/v1/auth/me')).assertOk();
			(await token.get('/api/v1/ledger/read')).assertOk();

			people[state] = {
				id: account.id,
				session,
				token,
				basic: { ...app, get: (path) => app.get(path, { headers: { authorization } }) },
			};
		}

		await administer(
			app,
			"INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')",
			[elsewhere.id, people.outsider?.id],
		);
		// The outsider's token is one of the other workspace.
		await administer(app, 'UPDATE api_tokens SET tenant_id = $1 WHERE user_id = $2', [
			elsewhere.id,
			people.outsider?.id,
		]);
		await administer(
			app,
			'DELETE FROM workspace_memberships WHERE tenant_id = 1 AND user_id = $1',
			[people.outsider?.id],
		);
		await administer(
			app,
			"UPDATE workspace_memberships SET status = 'suspended' WHERE user_id = $1",
			[people.suspended?.id],
		);

		const routes = ['/api/v1/notes', '/pages/notes', '/api/v1/ledger'];

		const open = ['/api/v1/open', '/pages/open'];

		const seen: Record<string, unknown> = {};

		const expected: Record<string, unknown> = {};

		const visit = async (label: string, client: TestCalls, path: string) => {
			const response = await client.get(path);

			seen[`${label} ${path}`] = response.status === 200 ? response.json : response.status;
		};

		for (const path of routes) {
			await visit('guest', app, path);
			expected[`guest ${path}`] = path.startsWith('/pages') ? 302 : 401;
		}

		for (const path of open) {
			await visit('guest', app, path);
			expected[`guest ${path}`] = { user: null };
		}

		for (const state of STATES) {
			const person = people[state] as Person;

			const member = state === 'member' || state === 'admin';

			// A password alone does not pass for an account with MFA.
			const credentials =
				state === 'admin'
					? (['session', 'token'] as const)
					: (['session', 'token', 'basic'] as const);

			for (const credential of credentials) {
				const client = person[credential];

				// An opaque token reaches only routes that name an ability.
				const paths = credential === 'token' ? ['/api/v1/ledger/read'] : routes;

				for (const path of paths) {
					await visit(`${state} ${credential}`, client, path);
					expected[`${state} ${credential} ${path}`] = member ? { user: person.id } : 403;
				}

				await visit(`${state} ${credential}`, client, '/api/v1/ledger/close');
				expected[`${state} ${credential} /api/v1/ledger/close`] =
					state === 'admin' ? { user: person.id } : 403;

				if (credential === 'token') {
					continue;
				}

				for (const path of open) {
					await visit(`${state} ${credential}`, client, path);
					// Signing in asks for the membership even where a guest may look.
					expected[`${state} ${credential} ${path}`] = member ? { user: person.id } : 403;
				}
			}

			// Account routes need no membership.
			seen[`${state} account`] = (await person.session.get('/api/v1/auth/me')).status;
			expected[`${state} account`] = 200;
		}

		expect(seen).toEqual(expected);

		for (const state of ['outsider', 'suspended'] as const) {
			(await (people[state] as Person).session.post('/api/v1/notes', {})).assertForbidden();
		}
	}, 60_000);
});

type Person = { id: number; session: TestCalls; token: TestCalls; basic: TestCalls };

describe('without workspaceGrants', () => {
	const definitionWithoutGrants = definition();

	const app = useApplication({ app: definitionWithoutGrants, root, environment });

	test('the first owner fills the workspace, and members do not manage it', async () => {
		const { accountCommands } = await buildApplication(definitionWithoutGrants, { root });

		ok(accountCommands?.provisionInitialAdmin);

		await accountCommands.provisionInitialAdmin(
			{ email: 'owner@example.test', name: 'Owner', password, tenantId: 1, localMfa: true },
			app.environment,
		);

		const [first] = await app.run((db) =>
			db.execute<{ id: number }>({
				text: 'SELECT user_id AS id FROM workspace_memberships',
				params: [],
			}),
		);

		ok(first);

		const owner = app.actingAs({ id: first.id, workspaceId: 1 });

		(
			await owner.post('/api/v1/workspace/memberships', {
				action: 'invite',
				email: 'joiner@example.test',
			})
		).assertStatus(202);

		// The guest registers and signs in, and is the joiner from here on.
		(
			await app.post('/api/v1/auth/register', {
				name: 'Joiner',
				email: 'joiner@example.test',
				password,
			})
		).assertStatus(201);
		await administer(
			app,
			'UPDATE users SET email_verified_at = NOW() WHERE email_verified_at IS NULL',
		);
		(await app.post('/api/v1/auth/login', { email: 'joiner@example.test', password })).assertOk();
		(await app.get('/pages/notes')).assertForbidden();

		(await app.post('/api/v1/auth/workspace-invitation', {})).assertOk();
		(await app.get('/pages/notes')).assertOk();

		(
			await app.post('/api/v1/workspace/memberships', {
				action: 'invite',
				email: 'third@example.test',
			})
		).assertForbidden();
		(await app.get('/api/v1/workspace/invitations')).assertForbidden();
		(await app.get('/api/v1/webhooks')).assertForbidden();
		(await owner.get('/api/v1/workspace/invitations')).assertOk();
		(await owner.get('/api/v1/webhooks')).assertOk();
	}, 60_000);
});
