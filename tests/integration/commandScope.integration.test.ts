/** What a command or script of the application does with `commandScope`, against PostgreSQL. */
import { expect, spyOn, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { DB } from '#core/database/model';
import { defineModel, field } from '#core/database/modelAuthoring';

import { composeDefinition } from '../../src/bootstrap/application/compose';
import type { SeedAccounts } from '../../src/bootstrap/auth/accountCreation';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import type { CommandScope } from '../../src/bootstrap/commandScope';
import { quoteSqlIdentifier, quoteSqlLiteral } from '../../src/core/tenant/postgresAppRole';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { ACCOUNT_PAGE_FILES, pageRoot } from '../helpers/pageRoot';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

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
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {
	static $fillable = ['name'] as const;
}

const SCIM_TOKEN = 'link-identity-provisioning-token';

const password = 'Correct-Horse-Battery-9!';

/** A provider that signs an ID token for whoever `person` names. */
function fakeProvider() {
	const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

	const person = { sub: '', email: '', nonce: '' };

	const server: ReturnType<typeof Bun.serve> = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request): Response {
			const issuer: string = `http://127.0.0.1:${server.port}`;

			switch (new URL(request.url).pathname) {
				case '/.well-known/openid-configuration':
					return Response.json({
						issuer,
						authorization_endpoint: `${issuer}/authorize`,
						token_endpoint: `${issuer}/token`,
						jwks_uri: `${issuer}/jwks`,
					});
				case '/jwks':
					return Response.json({
						keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256', use: 'sig' }],
					});
				default: {
					const now = Math.floor(Date.now() / 1000);

					const access = 'access-token';

					const encode = (value: unknown) =>
						Buffer.from(JSON.stringify(value)).toString('base64url');

					const body = `${encode({ alg: 'RS256', kid: 'k' })}.${encode({
						...person,
						iss: issuer,
						aud: 'client',
						iat: now,
						exp: now + 120,
						email_verified: true,
						at_hash: createHash('sha256')
							.update(access)
							.digest()
							.subarray(0, 16)
							.toString('base64url'),
					})}`;

					return Response.json({
						access_token: access,
						token_type: 'Bearer',
						id_token: `${body}.${sign('sha256', Buffer.from(body), privateKey).toString('base64url')}`,
					});
				}
			}
		},
	});

	return { server, person, issuer: `http://127.0.0.1:${server.port}` };
}

type Fixture = Parameters<Parameters<typeof withPostgresProvisioningFixture>[0]>[0];

async function application(fixture: Fixture, rls: boolean, issuer: string) {
	const root = await pageRoot(ACCOUNT_PAGE_FILES);

	const schema = resolve(import.meta.dir, '../../src/bootstrap/auth/accountSchema.ts');

	await writeFile(
		join(root, '0001_account_schema.ts'),
		`import { createAccountSchemaMigration } from ${JSON.stringify(schema)};\n` +
			`export default createAccountSchemaMigration('0001_account_schema', { rls: ${rls}, scim: true });\n`,
	);

	const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_link_ops_');

	const provider = (redirect: string) => ({
		OIDC_ISSUER: issuer,
		OIDC_CLIENT_ID: 'client',
		OIDC_CLIENT_SECRET: 'client-secret-of-sufficient-length-for-oidc',
		OIDC_REDIRECT_URI: redirect,
		OIDC_ALLOW_PRIVATE: 'true',
	});

	const environment = {
		APP_ENV: 'test',
		APP_URL: 'http://localhost',
		APP_DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
		DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
		MIGRATION_DATABASE_URL: fixture.connectionUrl(
			decodeURIComponent(new URL(process.env.MIGRATION_DATABASE_URL ?? '').username),
		),
		...(rls ? { OPERATIONS_DATABASE_URL: fixture.connectionUrl(operationsRole) } : {}),
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		OTEL_SDK_DISABLED: 'true',
		SESSION_SECRET: 'link-identity-session-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'link-identity-signing-secret-of-sufficient-length',
		OAUTH_STATE_SECRET: 'link-identity-state-secret-of-sufficient-length',
		TOKEN_HASH_PEPPER: 'link-identity-token-pepper-of-sufficient-length',
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		SCIM_TENANT_TOKENS: `1:${SCIM_TOKEN}`,
		...provider('http://localhost/auth/oidc/callback'),
		// A second workspace with a connection of its own, on its own host.
		...(rls
			? {
					ENTERPRISE_SSO_WORKSPACES: JSON.stringify({
						2: { oidc: provider('http://127.0.0.1/auth/oidc/callback') },
					}),
				}
			: {}),
	};

	const app = composeDefinition({
		root,
		frontend: 'react',
		tenancy: rls ? 'rls' : 'none',
		database: () => ({ url: environment.APP_DATABASE_URL }),
		migrations: { directory: '.' },
		publicTenancy: { resolveTenantId: async () => 1 },
		auth: defineAuth({
			model: User,
			guards: ['session', 'api'],
			scim: true,
			oidc: true,
		} as never),
	} as never);

	if (rls) {
		await fixture.admin.unsafe(
			`CREATE ROLE ${quoteSqlIdentifier(operationsRole)} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`,
		);
		fixture.ownRole(operationsRole);
	}

	await app.migrations.migrate(environment);

	if (rls) {
		await fixture.admin.unsafe(
			"INSERT INTO tenant (id, slug) VALUES (1, 'first'), (2, 'second') ON CONFLICT DO NOTHING",
		);
		await fixture.admin.unsafe(
			`GRANT USAGE ON SCHEMA public TO ${quoteSqlIdentifier(operationsRole)}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${quoteSqlIdentifier(operationsRole)}`,
		);
	}

	return { app, environment, root };
}

/** Run the guide's statement as the table's owner, a role that row level security applies to. */
async function removeLinks(fixture: Fixture, workspace: string, account: number) {
	const guide = await Bun.file(join(import.meta.dir, '../../docs/single-sign-on.md')).text();

	const statement = /```sql\n(BEGIN;\nALTER TABLE auth_external_identities[\s\S]*?)```/.exec(
		guide,
	)?.[1];

	const owner = quoteSqlIdentifier(fixture.ownerRole);

	await fixture.admin.unsafe(
		`GRANT USAGE ON SCHEMA public TO ${owner}; ALTER TABLE auth_external_identities OWNER TO ${owner}`,
	);

	const connection = new Bun.SQL(fixture.connectionUrl(fixture.ownerRole), { max: 1 });

	try {
		await connection
			.unsafe(
				(statement ?? '')
					.replace('workspace_id = 1', `workspace_id = ${workspace}`)
					.replace('user_id = 42', `user_id = ${account}`),
			)
			.simple();
	} finally {
		await connection.close();
	}
}

test(
	'a command links an existing account to a provider subject, which then signs in',
	() =>
		withPostgresProvisioningFixture(async (fixture) => {
			const provider = fakeProvider();

			const printed: string[] = [];

			const output = spyOn(console, 'log').mockImplementation(
				(line: unknown) => void printed.push(String(line)),
			);

			const { app, environment, root } = await application(fixture, true, provider.issuer);

			try {
				const events: unknown[] = [];

				const command = (await app.boot({
					mode: 'command',
					environment,
					migrate: false,
					authEventLogger: {
						info: (_message: string, context: unknown) => void events.push(context),
						warn: () => {},
					},
				} as never)) as unknown as {
					commandScope: CommandScope;
					application: { stop(): Promise<void> };
				};

				const server = await app.boot({
					mode: 'http',
					environment,
					migrate: false,
					server: { port: 0, native: { hostname: '127.0.0.1' } },
				});

				try {
					const url = (path: string) => new URL(path, server.server.url);

					const inWorkspace = <T>(id: string, work: (accounts: SeedAccounts) => Promise<T>) =>
						command.commandScope.withWorkspace(id, (_database, accounts) => work(accounts));

					const link = (email: string, subject: string, workspace = '1') =>
						inWorkspace(workspace, (accounts) =>
							accounts.linkIdentity({ email, provider: 'oidc', subject }),
						);

					const accountId = async (email: string) => {
						printed.length = 0;
						await link(email, 'subject-normal');

						return Number(/account (\d+)/.exec(printed.join())?.[1]);
					};

					const bindings = async () =>
						(await fixture.admin.unsafe('SELECT binding_key FROM auth_external_identities')).length;

					await inWorkspace('1', (accounts) =>
						accounts.create({ email: 'normal@example.test', password, verified: true }),
					);

					const provisioned = await fetch(url('/scim/v2/Users'), {
						method: 'POST',
						headers: {
							authorization: `Bearer ${SCIM_TOKEN}`,
							'content-type': 'application/scim+json',
						},
						body: JSON.stringify({
							schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
							userName: 'scim@example.test',
							externalId: 'directory-id',
						}),
					});

					expect(provisioned.status).toBe(201);

					/** The whole browser journey, ending at what the session says it is. */
					const signIn = async (sub: string, email: string) => {
						const started = await fetch(url('/auth/oidc'), {
							redirect: 'manual',
							headers: { host: 'localhost', accept: 'text/html' },
						});

						expect(started.status).toBe(302);

						const authorize = new URL(started.headers.get('location') ?? '');

						Object.assign(provider.person, {
							sub,
							email,
							nonce: authorize.searchParams.get('nonce') ?? '',
						});

						const state = authorize.searchParams.get('state') ?? '';

						const callback = await fetch(url(`/auth/oidc/callback?code=c&state=${state}`), {
							redirect: 'manual',
							headers: {
								host: 'localhost',
								accept: 'text/html',
								cookie: started.headers
									.getSetCookie()
									.map((value) => value.split(';')[0])
									.join('; '),
							},
						});

						const session = callback.headers
							.getSetCookie()
							.map((value) => value.split(';')[0])
							.join('; ');

						const me = await fetch(url('/api/v1/auth/me'), {
							headers: { host: 'localhost', cookie: session, accept: 'application/json' },
						});

						return me.status === 200 ? ((await me.json()) as { email: string }).email : me.status;
					};

					expect(await signIn('subject-normal', 'normal@example.test')).toBe(401);

					printed.length = 0;

					expect(await link('normal@example.test', 'subject-normal')).toEqual({ linked: true });
					expect(printed).toEqual([
						expect.stringMatching(/^Linked normal@example\.test to oidc \(account \d+\)\.$/),
					]);
					expect(events).toEqual([
						expect.objectContaining({ event: 'auth.provisioning', mechanism: 'oidc' }),
					]);

					// The same pair again changes nothing.
					expect(await link('normal@example.test', 'subject-normal')).toEqual({ linked: false });
					expect(events).toHaveLength(1);
					expect(await bindings()).toBe(1);

					await expect(link('scim@example.test', 'subject-normal')).rejects.toThrow(
						'That oidc subject is linked to another account.',
					);
					await expect(link('normal@example.test', 'another-subject')).rejects.toThrow(
						'normal@example.test is already linked to another oidc subject.',
					);
					await expect(link('nobody@example.test', 'subject-nobody')).rejects.toThrow(
						'No account of workspace 1 has the email nobody@example.test.',
					);
					await expect(link('normal@example.test', 'subject-normal', '2')).rejects.toThrow(
						'No account of workspace 2 has the email normal@example.test.',
					);
					await expect(
						inWorkspace('1', (accounts) =>
							accounts.linkIdentity({
								email: 'normal@example.test',
								provider: 'saml',
								subject: 'subject-normal',
							}),
						),
					).rejects.toThrow('Workspace 1 has no saml connection.');
					await expect(
						command.commandScope.withDatabase((_database, accounts) =>
							accounts.linkIdentity({
								email: 'scim@example.test',
								provider: 'oidc',
								subject: 'subject-scim',
							}),
						),
					).rejects.toThrow('inside a workspace');

					// Rolled back with the command: no line, no event, no binding.
					printed.length = 0;
					await expect(
						inWorkspace('1', async (accounts) => {
							await accounts.linkIdentity({
								email: 'scim@example.test',
								provider: 'oidc',
								subject: 'subject-scim',
							});
							throw new Error('the command failed');
						}),
					).rejects.toThrow('the command failed');
					expect(printed).toEqual([]);
					expect(events).toHaveLength(1);
					expect(await bindings()).toBe(1);

					expect(await link('scim@example.test', 'subject-scim')).toEqual({ linked: true });

					// Models work in both scopes, and row level security hides every row outside a workspace.
					const emails = async () => (await DB.transaction(() => User.query().get())).length;

					const { commandScope } = command;

					expect(
						await commandScope.withDatabase(async () => [
							await emails(),
							await commandScope.withWorkspace('1', emails),
							await commandScope.withWorkspace('2', emails),
							await User.query().get(),
						]),
					).toEqual([0, 2, 0, []]);

					expect(await signIn('subject-normal', 'normal@example.test')).toBe('normal@example.test');
					expect(await signIn('subject-scim', 'scim@example.test')).toBe('scim@example.test');

					await removeLinks(fixture, '1', await accountId('normal@example.test'));
					expect(await bindings()).toBe(1);
					expect(await signIn('subject-normal', 'normal@example.test')).toBe(401);
					expect(await link('normal@example.test', 'subject-new')).toEqual({ linked: true });
				} finally {
					await server.application.stop();
					await command.application.stop();
				}
			} finally {
				output.mockRestore();
				await provider.server.stop(true);
				await rm(root, { force: true, recursive: true });
			}
		}),
	60_000,
);

test(
	'forEachWorkspace enters every active workspace in turn, and stops at the one that fails',
	() =>
		withPostgresProvisioningFixture(async (fixture) => {
			const { app, environment, root } = await application(fixture, true, 'http://127.0.0.1:1');

			const output = spyOn(console, 'log').mockImplementation(() => {});

			const errors = spyOn(console, 'error').mockImplementation(() => {});

			try {
				await fixture.admin.unsafe(
					"INSERT INTO tenant (id, slug, status) SELECT id, 'w' || id, CASE WHEN id = 50 THEN 'suspended' ELSE 'active' END FROM generate_series(3, 130) id",
				);

				const command = (await app.boot({
					mode: 'command',
					environment,
					migrate: false,
				} as never)) as unknown as {
					commandScope: CommandScope;
					application: { stop(): Promise<void> };
				};

				try {
					const { commandScope } = command;

					const active = Array.from({ length: 130 }, (_, index) => index + 1).filter(
						(id) => id !== 50,
					);

					const visited: number[] = [];

					await commandScope.withDatabase(() =>
						commandScope.forEachWorkspace(async (database, accounts, id) => {
							const [setting] = await database.execute<{ id: string }>({
								text: "SELECT current_setting('app.tenant_id') AS id",
								params: [],
							});

							expect(Number(setting?.id)).toBe(id);

							if (id === 2) {
								await accounts.create({ email: 'two@example.test', password });
							}

							visited.push(id);
						}),
					);

					expect(visited).toEqual(active);

					const failure = new Error('not this one');

					visited.length = 0;

					await expect(
						commandScope.forEachWorkspace(async (_database, accounts, id) => {
							visited.push(id);
							await accounts.create({ email: `${id}@example.test`, password });

							if (id === 3) {
								throw failure;
							}
						}),
					).rejects.toBe(failure);
					expect(visited).toEqual([1, 2, 3]);
					expect(errors.mock.calls).toEqual([['forEachWorkspace stopped at workspace 3.']]);

					// Those before it stay committed; its own work is rolled back.
					const kept = await fixture.admin.unsafe(
						'SELECT tenant_id FROM users WHERE email_lookup IS NOT NULL ORDER BY tenant_id',
					);

					expect(kept.map((row: { tenant_id: number }) => row.tenant_id)).toEqual([1, 2, 2]);

					// An aborted signal ends the walk at the visit it arrived in.
					const stop = new AbortController();

					visited.length = 0;

					await expect(
						commandScope.forEachWorkspace(async (_database, _accounts, id) => {
							visited.push(id);

							if (id === 2) {
								stop.abort(new Error('stopped by the operator'));
							}
						}, stop.signal),
					).rejects.toThrow('stopped by the operator');
					expect(visited).toEqual([1, 2]);
				} finally {
					await command.application.stop();
				}
			} finally {
				errors.mockRestore();
				output.mockRestore();
				await rm(root, { force: true, recursive: true });
			}
		}),
	60_000,
);

test(
	'an application without workspaces links in workspace 1',
	() =>
		withPostgresProvisioningFixture(async (fixture) => {
			const { app, environment, root } = await application(fixture, false, 'http://127.0.0.1:1');

			const output = spyOn(console, 'log').mockImplementation(() => {});

			try {
				const command = (await app.boot({
					mode: 'command',
					environment,
					migrate: false,
				} as never)) as unknown as {
					commandScope: CommandScope;
					application: { stop(): Promise<void> };
				};

				try {
					const link = (database: 'database' | 'workspace') => {
						const work = async (_database: unknown, accounts: SeedAccounts) => {
							await accounts.create({ email: 'one@example.test', password });

							return accounts.linkIdentity({
								email: 'one@example.test',
								provider: 'oidc',
								subject: 'subject-one',
							});
						};

						return database === 'database'
							? command.commandScope.withDatabase(work)
							: command.commandScope.withWorkspace('1', work);
					};

					expect(await link('workspace')).toEqual({ linked: true });
					expect(await link('database')).toEqual({ linked: false });

					const visited: number[] = [];

					await command.commandScope.forEachWorkspace((_database, _accounts, id) => {
						visited.push(id);
					});

					expect(visited).toEqual([1]);

					// A script or command needs no scope of its own around models and `DB`.
					expect(
						await command.commandScope.withDatabase(() =>
							DB.transaction(async () => (await User.query().get()).length),
						),
					).toBe(1);
				} finally {
					await command.application.stop();
				}
			} finally {
				output.mockRestore();
				await rm(root, { force: true, recursive: true });
			}
		}),
	60_000,
);
