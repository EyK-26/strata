import { expect, test } from 'bun:test';

import {
	acceptWorkspaceInvite,
	changeWorkspaceMember,
	createWorkspacePolicy,
	requireWorkspaceRole,
	runWorkspaceAction,
	workspaceMetadata,
} from '@getstrata/bootstrap/membershipService';
import { authenticatedAuth, AuthManager } from '@getstrata/core/auth/guard';
import { currentOrgRole } from '@getstrata/core/auth/membershipContext';
import type { ApplicationConfig, ExecutionActor } from '@getstrata/core/contracts/application';

import { createHttpPersistence } from '../../src/bootstrap/httpPersistence';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import {
	createNativePersistenceApplication,
	sessionSql,
} from '../helpers/nativePersistenceApplication';

test('workspace selection reads live, scoped grants for HTTP and membership administration', async () => {
	await withIsolatedPostgres(async (isolated) => {
		const app = await createNativePersistenceApplication({
			default: 'main',
			connections: { main: isolatedConnection(isolated) },
		});

		try {
			await app.run(async (database) => {
				const sql = sessionSql(database);

				await sql.unsafe(`CREATE FUNCTION app_current_tenant_id() RETURNS integer
					LANGUAGE sql AS $$ SELECT current_setting('app.tenant_id')::integer $$`);
				await sql.unsafe(`CREATE TABLE workspace_memberships (
					tenant_id int, user_id int, role text, status text, PRIMARY KEY (tenant_id, user_id))`);
				await sql.unsafe(`CREATE TABLE api_tokens (
					id int, user_id int, tenant_id int, expires_at timestamptz)`);
				await sql.unsafe(`INSERT INTO workspace_memberships VALUES
					(1, 1, 'owner', 'active'), (2, 2, 'owner', 'active')`);
				await sql.unsafe("INSERT INTO api_tokens VALUES (7, 1, 2, NOW() + INTERVAL '1 hour')");
			});

			const invoke = createPersistenceInvocation(app.application, 'main');

			await invoke(
				{ kind: 'command', actor: { kind: 'system', policy: 'fixture.workspace-selection' } },
				async (ports) => {
					const policy = createWorkspacePolicy(['read'], {
						member: [],
						admin: ['edit'],
						owner: ['edit'],
					});

					const account = {
						id: 1,
						role: 'admin',
						is_active: true,
						auth_version: 0,
						mfa_enabled: true,
						email_verified_at: new Date(),
					};

					expect(await policy.forIssuance(ports.database, 1, account)).toEqual(['read', 'edit']);
					expect(await policy.forIssuance(ports.database, 2, account)).toBeNull();
					expect(
						await policy.forIssuance(ports.database, 1, { ...account, mfa_enabled: false }),
					).toEqual(['read']);
					const auth = new AuthManager(
						{
							authenticate: () =>
								authenticatedAuth(
									{
										isActive: true,
										authVersion: 0,
										id: 1,
										tokenId: 7,
										role: 'admin',
										abilities: ['edit', 'platform:write'],
									},
									'bearer',
								),
						},
						{ roleAbilities: () => ['*'], credentialCeiling: policy.credentialCeiling },
					);

					expect((await auth.resolve(new Request('https://one.test')))?.abilities).toEqual([
						'edit',
					]);

					const metadata = workspaceMetadata(ports, () => []);

					await expect(metadata.userTenantId()).rejects.toThrow('requires host selection');
				},
			);

			const visit = (host: string, token = false, assured = true, header?: string) => {
				const run = createHttpPersistence(invoke, {
					tenancy: 'rls',
					production: true,
					allowTenantDevHeaders: false,
					publicTenancy: { resolveTenantId: async (name) => (name === 'one.test' ? 1 : 2) },
					metadata: (ports) => ({
						...workspaceMetadata(ports, (role) =>
							role === 'member' ? ['read'] : ['read', 'edit'],
						),
						authenticate: async () =>
							authenticatedAuth(
								{
									isActive: true,
									authVersion: 0,
									id: 1,
									role: 'admin',
									emailVerifiedAt: new Date(),
									mfaEnabled: assured,
									...(token ? { tokenId: 7, abilities: ['edit'] } : {}),
								},
								token ? 'bearer' : 'session',
							),
						tenant: async (id) => ({ id, slug: String(id) }),
					}),
				});

				const target = new Request(`https://${host}/`, {
					headers: header ? { 'x-tenant-id': header } : {},
				});

				return run(target, async (request, ports) => {
					const user = await ports.auth.requireUser(request);

					const { tenant, memberships } = ports.established;

					expect(memberships).toHaveLength(1);
					expect(user.role).toBe('member');

					return Response.json({ role: currentOrgRole(tenant.id), abilities: user.abilities });
				});
			};

			const other = 'two.test';

			const owner = {
				id: 2,
				isActive: true,
				authVersion: 0,
				mfaEnabled: true,
				emailVerifiedAt: new Date(),
			};

			const actor = { id: 1, isActive: true, authVersion: 0, emailVerifiedAt: new Date() };

			expect(await (await visit('one.test', false, false)).json()).toEqual({
				role: 'member',
				abilities: ['read'],
			});
			expect(await (await visit('one.test')).json()).toEqual({
				role: 'owner',
				abilities: ['read', 'edit'],
			});
			await expect(visit(other)).rejects.toThrow('Active workspace membership required');
			await expect(visit('one.test', false, true, '2')).rejects.toThrow('Tenant header');
			await app.tenant(2, async (db) => {
				const invite = (extra: object) =>
					changeWorkspaceMember(db, { ...owner, ...extra }, { action: 'invite', userId: 1 });

				await expect(invite({ isActive: false })).rejects.toThrow('Active account required');
				await expect(invite({ mfaEnabled: false })).rejects.toThrow('Active workspace role');
				await expect(invite({ emailVerifiedAt: null })).rejects.toThrow('Active workspace role');
				await expect(invite({ tokenId: 7, abilities: [] })).rejects.toThrow('management ability');
				await expect(
					changeWorkspaceMember(db, owner, { action: 'remove', userId: 2 }),
				).rejects.toThrow('Workspace change is not permitted');
				const unknown = JSON.parse('{"action":"archive","userId":1}');

				await expect(changeWorkspaceMember(db, owner, unknown)).rejects.toThrow(
					'Unknown workspace change',
				);
				expect(await invite({})).toBe(true);
				expect(await changeWorkspaceMember(db, owner, { action: 'invite', userId: 1 })).toBe(false);
			});
			await expect(visit(other)).rejects.toThrow('Active workspace membership required');
			await app.tenant(2, async (db) => {
				await expect(
					acceptWorkspaceInvite(db, { isActive: true, authVersion: 0, id: 1 }),
				).rejects.toThrow('Verify');
				expect(await acceptWorkspaceInvite(db, actor)).toBe(true);
				expect(await acceptWorkspaceInvite(db, actor)).toBe(false);
			});
			expect(await (await visit(other)).json()).toEqual({ role: 'member', abilities: ['read'] });
			await expect(visit('one.test', true)).rejects.toThrow('Active workspace membership required');
			await app.tenant(2, async (db) => {
				await changeWorkspaceMember(db, owner, { action: 'role', userId: 1, role: 'admin' });
			});
			expect(await (await visit(other, true)).json()).toEqual({
				role: 'admin',
				abilities: ['edit'],
			});
			await app.tenant(2, async (db) => {
				await changeWorkspaceMember(db, owner, { action: 'role', userId: 1, role: 'member' });
			});
			expect(await (await visit(other, true)).json()).toEqual({ role: 'member', abilities: [] });

			for (const action of ['suspend', 'resume', 'remove'] as const) {
				await app.tenant(2, (db) => changeWorkspaceMember(db, owner, { action, userId: 1 }));

				if (action === 'resume') {
					expect((await visit(other)).status).toBe(200);
					continue;
				}

				await expect(visit(other)).rejects.toThrow('Active workspace membership required');
				await expect(app.tenant(2, (db) => requireWorkspaceRole(db, actor))).rejects.toThrow(
					'Active workspace role required',
				);
			}

			expect((await visit('one.test')).status).toBe(200);
		} finally {
			await app.close();
		}
	}, 'workspace_roles');
}, 15_000);

test(
	'workspace actions recheck live accounts, tokens and membership before writing',
	() =>
		withIsolatedPostgres(async (isolated) => {
			const app = await createNativePersistenceApplication({
				default: 'main',
				connections: { main: isolatedConnection(isolated, 1) },
			});

			const query = <T>(text: string) => app.run((db) => sessionSql(db).unsafe<T>(text));

			try {
				await query(`CREATE FUNCTION app_current_tenant_id() RETURNS integer
				LANGUAGE sql AS $$ SELECT current_setting('app.tenant_id')::integer $$`);
				await query(`CREATE TABLE users (id int PRIMARY KEY, is_active bool, auth_version int,
				email_verified_at timestamptz, mfa_enabled bool)`);
				await query(`CREATE TABLE workspace_memberships (
				tenant_id int, user_id int, role text, status text, PRIMARY KEY (tenant_id, user_id))`);
				await query(`CREATE TABLE api_tokens (id int PRIMARY KEY, tenant_id int, user_id int,
				expires_at timestamptz, abilities jsonb)`);
				await query('CREATE TABLE workspace_entries (tenant_id int, user_id int, token_id int)');
				await query("INSERT INTO users VALUES (7, true, 3, '2026-01-01T00:00:00Z', true)");
				await query(`INSERT INTO workspace_memberships VALUES
				(1, 7, 'admin', 'active'), (2, 7, 'owner', 'active')`);
				await query(`INSERT INTO api_tokens VALUES
				(13, 1, 7, now() + interval '1 hour', '["workspace:manage"]'),
				(14, 2, 7, now() + interval '1 hour', '["workspace:manage"]'),
				(15, 1, 8, now() + interval '1 hour', '["workspace:manage"]'),
				(16, 1, 7, now() - interval '1 hour', '["workspace:manage"]'),
				(17, 1, 7, now() + interval '1 hour', '["read"]')`);

				const ability = 'workspace:manage';

				const tenant = { id: 1 };

				const claims = { id: 7, authVersion: 3, abilities: [ability, 'billing'] };

				const actor = (overrides: ApplicationConfig = {}): ExecutionActor => ({
					kind: 'principal',
					claims: { ...claims, ...overrides },
				});

				const policy = createWorkspacePolicy(['read'], {
					member: [],
					admin: [ability],
					owner: [ability, 'billing'],
				});

				const invoke = createPersistenceInvocation(app.application, 'main');

				const execute = (principal: ExecutionActor, required = ability, useWorkerPort = false) =>
					invoke({ kind: 'command', actor: principal, tenant }, (ports) =>
						runWorkspaceAction(
							{
								actor: principal,
								tenant,
								policy: ports.policy,
								...(useWorkerPort
									? {
											withTenantDatabase: (work) =>
												ports.policy.run(
													ports.database,
													{ kind: 'tenant', tenantId: tenant.id },
													work,
												),
										}
									: { database: ports.database }),
							},
							policy,
							{ role: 'admin', ability: required },
							async (tx, user) => {
								await tx.execute({
									text: 'INSERT INTO workspace_entries VALUES(app_current_tenant_id(), $1, $2)',
									params: [user.id, user.tokenId ?? null],
								});

								return user;
							},
						),
					);

				await expect(execute({ kind: 'system', policy: 'fixture' })).rejects.toThrow(
					'Workspace principal required.',
				);
				const invalidClaims: ApplicationConfig[] = [
					{ id: '7' },
					{ id: 0 },
					{ authVersion: -1 },
					{ authVersion: 1.5 },
					{ abilities: ability },
					{ abilities: ['read'] },
					{ tokenId: '13' },
					{ tokenId: 0 },
				];

				for (const invalid of invalidClaims) {
					await expect(execute(actor(invalid))).rejects.toThrow(
						'Dispatch did not authorize this action.',
					);
				}

				await expect(execute(actor({ authVersion: 2 }))).rejects.toThrow(
					'Account no longer authorizes this action.',
				);
				await query('UPDATE users SET is_active = false');
				await expect(execute(actor())).rejects.toThrow('Account no longer authorizes this action.');
				await query('UPDATE users SET is_active = true, mfa_enabled = false');
				await expect(execute(actor())).rejects.toThrow('Active workspace role required.');
				await query('UPDATE users SET mfa_enabled = true');
				await query("UPDATE workspace_memberships SET status = 'suspended' WHERE tenant_id = 1");
				await expect(execute(actor())).rejects.toThrow('Active workspace role required.');
				await query("UPDATE workspace_memberships SET status = 'active' WHERE tenant_id = 1");

				for (const tokenId of [14, 15, 16, 17, 18]) {
					await expect(execute(actor({ tokenId }))).rejects.toThrow(
						'Token no longer authorizes this action.',
					);
				}

				await expect(execute(actor(), 'billing')).rejects.toThrow('Workspace ability required.');
				expect(await query('SELECT * FROM workspace_entries')).toEqual([]);

				const expected = {
					id: 7,
					authVersion: 3,
					isActive: true,
					mfaEnabled: true,
					emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
					abilities: [ability],
				};

				expect(await execute(actor())).toEqual(expected);
				expect(await execute(actor({ tokenId: 13 }), ability, true)).toEqual({
					...expected,
					tokenId: 13,
				});
				expect(
					await query('SELECT * FROM workspace_entries ORDER BY token_id NULLS FIRST'),
				).toEqual([
					{ tenant_id: 1, user_id: 7, token_id: null },
					{ tenant_id: 1, user_id: 7, token_id: 13 },
				]);

				await app.run(async (db) => {
					await sessionSql(db).unsafe("SELECT set_config('app.tenant_id', '2', false)");

					try {
						expect(await changeWorkspaceMember(db, expected, { action: 'invite', userId: 8 })).toBe(
							true,
						);
					} finally {
						await sessionSql(db).unsafe('RESET app.tenant_id');
					}
				});
				expect(await query('SELECT * FROM workspace_memberships WHERE user_id = 8')).toEqual([
					{ tenant_id: 2, user_id: 8, status: 'invited', role: 'member' },
				]);
			} finally {
				await app.close();
			}
		}, 'workspace_action'),
	15_000,
);
