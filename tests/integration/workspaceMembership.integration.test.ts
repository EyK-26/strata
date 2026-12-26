import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import {
	acceptWorkspaceInvite,
	changeWorkspaceMember,
	createWorkspacePolicy,
	requireWorkspaceRole,
	workspaceMetadata,
} from '#bootstrap/membershipService';
import { authenticatedAuth, AuthManager } from '#core/auth/guard';
import { currentOrgRole } from '#core/auth/membershipContext';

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
				await sql.unsafe('CREATE TABLE users (id int, email_lookup text)');
				await sql.unsafe("INSERT INTO users VALUES (1, 'one@example.test')");
				await sql.unsafe(`CREATE TABLE workspace_invitations (id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id int, email_lookup text,
					email text, role text, created_at timestamptz, expires_at timestamptz,
					PRIMARY KEY (tenant_id, email_lookup))`);
				await sql.unsafe(`CREATE TABLE workspace_invitation_mail (tenant_id int, email_lookup text,
					sent_at timestamptz, PRIMARY KEY (tenant_id, email_lookup))`);
				await sql.unsafe(`CREATE TABLE workspace_removals (tenant_id int, user_id int,
					removed_at timestamptz, PRIMARY KEY (tenant_id, user_id))`);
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

					expect(await policy.forIssuance(ports.database, 1, account)).toEqual([
						'read',
						'workspace:manage',
						'edit',
					]);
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
			await expect(visit(other)).rejects.toThrow('not a member of this workspace yet');
			await expect(visit('one.test', false, true, '2')).rejects.toThrow('Tenant header');
			await app.tenant(2, async (db) => {
				const invite = (extra: object) =>
					changeWorkspaceMember(
						db,
						{ ...owner, ...extra },
						{
							action: 'invite',
							emailLookup: 'one@example.test',
							storedEmail: 'one@example.test',
							role: 'member',
						},
					);

				await expect(invite({ isActive: false })).rejects.toThrow('Active account required');
				await expect(invite({ mfaEnabled: false })).rejects.toThrow('Active workspace role');
				await expect(invite({ emailVerifiedAt: null })).rejects.toThrow('Active workspace role');
				await expect(invite({ tokenId: 7, abilities: [] })).rejects.toThrow('management ability');
				await expect(
					changeWorkspaceMember(db, owner, { action: 'remove', userId: 2 }),
				).rejects.toThrow('Workspace change is not permitted');
				// An administrator may invite members, never other administrators.
				await sessionSql(db).unsafe(
					"UPDATE workspace_memberships SET role = 'admin' WHERE user_id = $1",
					[owner.id],
				);
				await expect(
					changeWorkspaceMember(db, owner, {
						action: 'invite',
						emailLookup: 'one@example.test',
						storedEmail: 'one@example.test',
						role: 'admin',
					}),
				).rejects.toThrow('Workspace change is not permitted');
				await sessionSql(db).unsafe(
					"UPDATE workspace_memberships SET role = 'owner' WHERE user_id = $1",
					[owner.id],
				);
				// Nor may an administrator replace an owner's pending invitation of an administrator.
				const pending = {
					action: 'invite',
					emailLookup: 'pending@example.test',
					storedEmail: 'pending@example.test',
				} as const;

				await changeWorkspaceMember(db, owner, { ...pending, role: 'admin' });
				await sessionSql(db).unsafe(
					"UPDATE workspace_memberships SET role = 'admin' WHERE user_id = $1",
					[owner.id],
				);
				await expect(
					changeWorkspaceMember(db, owner, { ...pending, role: 'member' }),
				).rejects.toThrow('Workspace change is not permitted');
				await sessionSql(db).unsafe(
					"UPDATE workspace_memberships SET role = 'owner' WHERE user_id = $1",
					[owner.id],
				);
				expect(
					await changeWorkspaceMember(db, owner, {
						action: 'revoke',
						emailLookup: pending.emailLookup,
					}),
				).toBe(true);
				await sessionSql(db).unsafe('DELETE FROM workspace_invitation_mail');

				const unknown = JSON.parse('{"action":"archive","userId":1}');

				await expect(changeWorkspaceMember(db, owner, unknown)).rejects.toThrow(
					'Unknown workspace change',
				);
				// Every refusal came before the write.
				expect(await sessionSql(db).unsafe('SELECT 1 FROM workspace_invitations')).toHaveLength(0);
				// Only the first invitation of an address within the window is due an email.
				expect(await invite({})).toBe(true);
				expect(await invite({})).toBe(false);
			});
			await expect(visit(other)).rejects.toThrow('not a member of this workspace yet');
			await app.tenant(2, async (db) => {
				await expect(
					acceptWorkspaceInvite(db, { isActive: true, authVersion: 0, id: 1 }),
				).rejects.toThrow('Verify');
				expect(await acceptWorkspaceInvite(db, actor)).toBe(true);
				expect(await acceptWorkspaceInvite(db, actor)).toBe(false);
			});
			expect(await (await visit(other)).json()).toEqual({ role: 'member', abilities: ['read'] });
			await expect(visit('one.test', true)).rejects.toThrow('API token does not give access');
			await app.tenant(2, async (db) => {
				// Every administrator manages the workspace, but only an owner changes roles.
				const actAs = (role: string) =>
					sessionSql(db).unsafe('UPDATE workspace_memberships SET role = $1 WHERE user_id = $2', [
						role,
						owner.id,
					]);

				await actAs('admin');

				for (const role of ['admin', 'member'] as const) {
					await expect(
						changeWorkspaceMember(db, owner, { action: 'role', userId: 1, role }),
					).rejects.toThrow('Workspace change is not permitted');
				}

				await actAs('owner');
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
			// A pool has no commit hooks: the change opens its own transaction.
			const pool = {
				transaction: <T>(work: Parameters<typeof app.tenant<T>>[1]) => app.tenant(2, work),
			};

			expect(
				await changeWorkspaceMember(pool as never, owner, {
					action: 'revoke',
					emailLookup: 'absent@example.test',
				}),
			).toBe(false);

			for (const action of ['suspend', 'resume', 'remove'] as const) {
				await app.tenant(2, (db) => changeWorkspaceMember(db, owner, { action, userId: 1 }));

				if (action === 'resume') {
					expect((await visit(other)).status).toBe(200);
					continue;
				}

				await expect(visit(other)).rejects.toThrow('not a member of this workspace yet');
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

test('a revoked invitation never becomes a membership, however the accept interleaves', async () => {
	await withIsolatedPostgres(async (isolated) => {
		const app = await createNativePersistenceApplication({
			default: 'main',
			connections: { main: isolatedConnection(isolated) },
		});

		const observer = new SQL(isolated.url);

		try {
			await app.run(async (database) => {
				const sql = sessionSql(database);

				await sql.unsafe(`CREATE FUNCTION app_current_tenant_id() RETURNS integer
					LANGUAGE sql AS $$ SELECT current_setting('app.tenant_id')::integer $$`);
				await sql.unsafe(`CREATE TABLE workspace_memberships (
					tenant_id int, user_id int, role text, status text, PRIMARY KEY (tenant_id, user_id))`);
				await sql.unsafe('CREATE TABLE users (id int, email_lookup text)');
				await sql.unsafe("INSERT INTO users VALUES (1, 'one@example.test')");
				await sql.unsafe(`CREATE TABLE workspace_invitations (id uuid NOT NULL DEFAULT gen_random_uuid(), tenant_id int, email_lookup text,
					email text, role text, created_at timestamptz, expires_at timestamptz,
					PRIMARY KEY (tenant_id, email_lookup))`);
				await sql.unsafe(`CREATE TABLE workspace_invitation_mail (tenant_id int, email_lookup text,
					sent_at timestamptz, PRIMARY KEY (tenant_id, email_lookup))`);
				await sql.unsafe(`CREATE TABLE workspace_removals (tenant_id int, user_id int,
					removed_at timestamptz, PRIMARY KEY (tenant_id, user_id))`);
				await sql.unsafe("INSERT INTO workspace_memberships VALUES (1, 9, 'owner', 'active')");
			});

			const owner = {
				id: 9,
				isActive: true,
				authVersion: 0,
				mfaEnabled: true,
				emailVerifiedAt: new Date(),
			};

			const invitee = { id: 1, isActive: true, authVersion: 0, emailVerifiedAt: new Date() };

			const reset = () =>
				app.tenant(1, async (db) => {
					const sql = sessionSql(db);

					await sql.unsafe('DELETE FROM workspace_memberships WHERE user_id = 1');
					await sql.unsafe('DELETE FROM workspace_invitations');
					await sql.unsafe(`INSERT INTO workspace_invitations
						(tenant_id, email_lookup, email, role, created_at, expires_at) VALUES (1, 'one@example.test',
						'one@example.test', 'member', now(), now() + interval '1 day')`);
				});

			const revoke = (db: Parameters<typeof changeWorkspaceMember>[0]) =>
				changeWorkspaceMember(db, owner, { action: 'revoke', emailLookup: 'one@example.test' });

			const memberships = async () =>
				(await observer.unsafe('SELECT 1 FROM workspace_memberships WHERE user_id = 1')).length;

			/** Resolves once `work` has finished or waits for a row lock. */
			async function settledOrBlocked(work: Promise<unknown>) {
				let settled = false;

				const observe = () => {
					settled = true;
				};

				void work.then(observe, observe);

				while (!settled) {
					const blocked = await observer.unsafe(
						`SELECT 1 FROM pg_stat_activity
						WHERE datname = current_database() AND wait_event_type = 'Lock'`,
					);

					if (blocked.length) {
						return;
					}
				}
			}

			// Revoking by an id that names no invitation of this workspace answers false.
			const [elsewhere] = await observer.unsafe(`INSERT INTO workspace_invitations
				(tenant_id, email_lookup, email, role, created_at, expires_at) VALUES (2, 'two@example.test',
				'two@example.test', 'member', now(), now() + interval '1 day') RETURNING id`);

			for (const invitationId of [
				'first',
				'1b4e28ba-2fa1-41d2-883f-0016d3cca427',
				String(elsewhere.id),
			]) {
				expect(
					await app.tenant(1, (db) =>
						changeWorkspaceMember(db, owner, { action: 'revoke', invitationId }),
					),
				).toBeFalse();
			}

			expect(
				await observer.unsafe('SELECT 1 FROM workspace_invitations WHERE tenant_id = 2'),
			).toHaveLength(1);

			// The revocation holds its delete open while the accept starts, then commits.
			await reset();
			let accepting: Promise<boolean> | undefined;

			await app.tenant(1, async (db) => {
				expect(await revoke(db)).toBe(true);
				accepting = app.tenant(1, (other) => acceptWorkspaceInvite(other, invitee));
				await settledOrBlocked(accepting);
			});
			expect(await accepting).toBe(false);
			expect(await memberships()).toBe(0);

			// The accept holds its transaction open while the revocation starts, then commits.
			await reset();
			let revoking: Promise<boolean> | undefined;

			await app.tenant(1, async (db) => {
				expect(await acceptWorkspaceInvite(db, invitee)).toBe(true);
				revoking = app.tenant(1, (other) => revoke(other));
				await settledOrBlocked(revoking);
			});
			expect(await revoking).toBe(false);
			expect(await memberships()).toBe(1);
		} finally {
			await observer.close();
			await app.close();
		}
	}, 'workspace_revocation');
}, 15_000);
