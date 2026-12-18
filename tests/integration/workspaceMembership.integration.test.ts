import { expect, test } from 'bun:test';

import {
	acceptWorkspaceInvite,
	changeWorkspaceMember,
	createWorkspacePolicy,
	requireWorkspaceRole,
	workspaceMetadata,
} from '@getstrata/bootstrap/membershipService';
import { authenticatedAuth, AuthManager } from '@getstrata/core/auth/guard';
import { currentOrgRole } from '@getstrata/core/auth/membershipContext';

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
