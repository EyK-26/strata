/**
 * Under row-level security a signed-in identity reaches a workspace's routes only as its member,
 * whatever it signed in with and whether or not `workspaceGrants` adds abilities.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { defineRoutes, get, post } from '@getstrata/bootstrap/routes';
import { currentAuthUser } from '@getstrata/core/auth/authContext';
import { SQL } from 'bun';

import { buildApplication, defineApplication } from '../../src/bootstrap/application';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { createTestApp, resetTestDatabase, testEnvironment } from '../../src/bootstrap/testing';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { generateTotp } from '../../src/core/security/totp';
import { User } from '../helpers/accountFlowFixture';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createIsolatedPostgres } from '../helpers/isolatedPostgres';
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

const suffix = crypto.randomUUID().replaceAll('-', '');

const role = `access_runtime_${suffix}`;

const operator = `access_operator_${suffix}`;

const password = `Access-${crypto.randomUUID()}`;

let root = '';

let database: Awaited<ReturnType<typeof createIsolatedPostgres>>;

let input: Record<string, string>;

async function administer<T>(statement: string, params: unknown[] = []): Promise<T[]> {
	const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

	try {
		return await sql.unsafe<T[]>(statement, params);
	} finally {
		await sql.close();
	}
}

beforeAll(async () => {
	root = await pageRoot(ACCOUNT_PAGE_FILES);
	await mkdir(join(root, 'src/db/migrations'), { recursive: true });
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
	database = await createIsolatedPostgres('workspace_access');

	const secret = crypto.randomUUID();

	const runtime = new URL(database.url);

	await administer(`CREATE ROLE ${role} LOGIN PASSWORD '${secret}'`);
	await administer(`CREATE ROLE ${operator} LOGIN PASSWORD '${secret}' BYPASSRLS NOINHERIT`);
	runtime.username = role;
	runtime.password = secret;

	const operations = new URL(runtime);

	operations.username = operator;
	input = {
		TEST_DATABASE_URL: runtime.href,
		TEST_MIGRATION_DATABASE_URL: database.url,
		TEST_OPERATIONS_DATABASE_URL: operations.href,
		SESSION_SECRET: 's'.repeat(48),
		TOKEN_HASH_PEPPER: 'p'.repeat(48),
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		AUTH_BASIC_ENABLED: 'true',
		LOGIN_RATE_LIMIT_MAX_ATTEMPTS: '1000',
	};
});

afterAll(async () => {
	await administer(`DROP OWNED BY ${role}, ${operator}`);
	await administer(`DROP ROLE ${role}, ${operator}`);
	await database?.drop();
	await rm(root, { recursive: true, force: true });
});

const STATES = ['member', 'admin', 'outsider', 'suspended'] as const;

test.each([
	['without workspaceGrants', undefined],
	['with workspaceGrants', { owner: [], admin: ['extra:read'], member: [] }],
])(
	'workspace routes admit members alone %s',
	async (_label, grants) => {
		const app = definition(grants);

		await resetTestDatabase(app, input, { root });

		const tested = await createTestApp(app, {
			environment: testEnvironment(input, app) ?? {},
			root,
		});

		try {
			await administer("INSERT INTO tenant (id, slug) VALUES (2, 'two') ON CONFLICT DO NOTHING");

			const people: Record<string, { id: number; session: Client; token: Client; basic: Client }> =
				{};

			const { testFixtures } = tested.app;

			ok(testFixtures);

			for (const state of STATES) {
				const email = `${state}@example.test`;

				const account = await testFixtures.users.create({
					email,
					password,
					verified: true,
					mfa: state === 'admin',
				});

				// The session is opened before MFA is on, which would add a second login step.
				await administer('UPDATE users SET mfa_enabled = FALSE WHERE id = $1', [account.id]);

				const session = await tested.client().withCsrf();

				const signedIn = await session.postJson('/api/v1/auth/login', { email, password });

				expect(signedIn.status).toBe(200);

				// An elevated role counts once the account has MFA.
				if (state === 'admin') {
					await administer('UPDATE users SET mfa_enabled = TRUE WHERE id = $1', [account.id]);
					await administer("UPDATE workspace_memberships SET role = 'admin' WHERE user_id = $1", [
						account.id,
					]);
				}

				await session.withCsrf();

				const code = account.code();

				const issued = await session.postJson('/api/v1/auth/tokens', {
					email,
					password,
					...(code ? { mfa_code: code } : {}),
					token_name: state,
					abilities: state === 'admin' ? ['ledger:read', 'ledger:close'] : ['ledger:read'],
				});

				expect(issued.status).toBe(200);

				const body = (await issued.json()) as { token: string };

				const token = tested.client();

				token.actingAs({ bearer: body.token });

				const basic = tested.client();

				const header = `Basic ${btoa(`${email}:${password}`)}`;

				people[state] = {
					id: account.id,
					session,
					token,
					basic: {
						...basic,
						get: (path) => basic.get(path, { headers: { authorization: header } }),
					},
				};
			}

			// Credentials were issued to members; membership is what each request is judged by.
			await administer(
				"INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES (2, $1, 'owner', 'active')",
				[people.outsider?.id],
			);
			// The outsider's token is one of the other workspace.
			await administer('UPDATE api_tokens SET tenant_id = 2 WHERE user_id = $1', [
				people.outsider?.id,
			]);
			await administer('DELETE FROM workspace_memberships WHERE tenant_id = 1 AND user_id = $1', [
				people.outsider?.id,
			]);
			await administer("UPDATE workspace_memberships SET status = 'suspended' WHERE user_id = $1", [
				people.suspended?.id,
			]);

			const guest = tested.client();

			const routes = ['/api/v1/notes', '/pages/notes', '/api/v1/ledger'];

			const open = ['/api/v1/open', '/pages/open'];

			const seen: Record<string, unknown> = {};

			const expected: Record<string, unknown> = {};

			const visit = async (label: string, client: Client, path: string) => {
				const response = await client.get(path);

				seen[`${label} ${path}`] =
					response.status === 200
						? ((await response.json()) as { user: unknown })
						: response.status;
			};

			for (const path of routes) {
				await visit('guest', guest, path);
				expected[`guest ${path}`] = path.startsWith('/pages') ? 302 : 401;
			}

			for (const path of open) {
				await visit('guest', guest, path);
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
				const me = await person.session.get('/api/v1/auth/me');

				seen[`${state} account`] = me.status;
				expected[`${state} account`] = 200;
			}

			expect(seen).toEqual(expected);

			for (const state of ['outsider', 'suspended'] as const) {
				const session = people[state]?.session as Client;

				await session.withCsrf();
				expect((await session.postJson('/api/v1/notes', {})).status).toBe(403);
			}
		} finally {
			await tested.stop();
		}
	},
	60_000,
);

type Person = { id: number; session: Client; token: Client; basic: Client };

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof createTestApp>>['client']>>;

test('without workspaceGrants the first owner fills the workspace, and members do not manage it', async () => {
	const app = definition();

	await resetTestDatabase(app, input, { root });

	const environment = testEnvironment(input, app) ?? {};

	const tested = await createTestApp(app, { environment, root });

	try {
		const { accountCommands } = await buildApplication(app, { root });

		ok(accountCommands?.provisionInitialAdmin);
		const provisioned = await accountCommands.provisionInitialAdmin(
			{
				email: 'owner@example.test',
				name: 'Owner',
				password,
				tenantId: 1,
				localMfa: true,
			},
			environment,
		);

		const secret = new URL(provisioned?.otpauth ?? '').searchParams.get('secret') ?? '';

		const owner = await tested.client().withCsrf();

		const ownerLogin = await owner.postJson('/api/v1/auth/login', {
			email: 'owner@example.test',
			password,
			mfa_code: generateTotp(secret),
		});

		expect(ownerLogin.status).toBe(200);
		await owner.withCsrf();

		const invited = await owner.postJson('/api/v1/workspace/memberships', {
			action: 'invite',
			email: 'joiner@example.test',
		});

		expect(invited.status).toBe(202);

		const joiner = await tested.client().withCsrf();

		const registered = await joiner.postJson('/api/v1/auth/register', {
			name: 'Joiner',
			email: 'joiner@example.test',
			password,
		});

		expect(registered.status).toBe(201);
		await administer('UPDATE users SET email_verified_at = NOW() WHERE email_verified_at IS NULL');
		await joiner.withCsrf();
		expect(
			(await joiner.postJson('/api/v1/auth/login', { email: 'joiner@example.test', password }))
				.status,
		).toBe(200);
		expect((await joiner.get('/pages/notes')).status).toBe(403);

		await joiner.withCsrf();
		expect((await joiner.postJson('/api/v1/auth/workspace-invitation', {})).status).toBe(200);
		expect((await joiner.get('/pages/notes')).status).toBe(200);

		await joiner.withCsrf();
		const refused = await joiner.postJson('/api/v1/workspace/memberships', {
			action: 'invite',
			email: 'third@example.test',
		});

		expect(refused.status).toBe(403);
		expect((await joiner.get('/api/v1/workspace/invitations')).status).toBe(403);
		expect((await joiner.get('/api/v1/webhooks')).status).toBe(403);
		expect((await owner.get('/api/v1/workspace/invitations')).status).toBe(200);
		expect((await owner.get('/api/v1/webhooks')).status).toBe(200);
	} finally {
		await tested.stop();
	}
}, 60_000);
