/**
 * The accounts of a workspace, as an application and its directory meet them: through models and
 * rules, the member list and SCIM. Every request and query runs on the restricted login.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

import { SQL } from 'bun';

import { defineModel, field } from '#core/database/modelAuthoring';
import { postgresUrlOptions } from '#core/database/postgresNative';
import { FormRequest } from '#core/http/formRequest';
import { exists, rule } from '#core/validation/rules';

import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { addPendingMember, changeWorkspaceMember } from '../../src/bootstrap/membershipService';
import { createModuleServices } from '../../src/bootstrap/moduleServices';
import { defineRoutes, get, type ModuleServices, post } from '../../src/bootstrap/routes';
import { useApplication } from '../../src/bootstrap/testing';
import type { TestResponse } from '../../src/bootstrap/testing/response';
import {
	accountApplication,
	duringTransaction,
	enrol,
	source,
} from '../helpers/accountApplication';
import { User } from '../helpers/definedUser';
import { openAccount } from '../helpers/openAccount';

const DIRECTORY_TOKEN = 'directory-token-of-workspace-one-and-more';

const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';

let services: ModuleServices;

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), body: field.string(), user_id: field.number() },
}) {
	static $fillable = ['body', 'user_id'] as const;
	static $timestamps = false;

	author() {
		return this.belongsTo(User, 'user_id');
	}
}

class AssignRequest extends FormRequest.rules({ account: [rule.required(), rule.integer()] }) {
	protected override databaseRules() {
		return { account: exists((id: number) => User.where({ id }), 'Nobody here has this id.') };
	}
}

const application = defineApplication({
	name: 'members',
	workspaces: { subdomains: true },
	auth: defineAuth({
		model: User,
		guards: ['session', 'api'],
		encryptEmail: true,
		registration: true,
		scim: true,
		workspaceGrants: { owner: [], admin: [], member: [] },
	}),
	register: { models: [Note] },
	routes: {
		api: defineRoutes({
			assign: post('/assign', ({ input }) => Response.json(input), {
				auth: 'required',
				input: AssignRequest,
			}),
			people: get('/people', async () => Response.json(await services.workspaces.members()), {
				auth: 'required',
			}),
		}),
	},
});

const fixture = () =>
	accountApplication('members', {
		rls: true,
		environment: { SCIM_BEARER_TOKEN: DIRECTORY_TOKEN },
		migrations: {
			'0003_notes': `import { defineMigration } from ${source('core/database/migrations/runner.ts')};
export default defineMigration({
	name: '0003_notes',
	up(schema) {
		schema.createWorkspaceTable('notes', (table) => {
			table.id();
			table.text('body');
			table.foreignId('user_id').constrained('users');
		});
		schema.createWorkspaceTable('note_links', (table) => {
			table.id();
			table.foreignId('note_id').constrainedToWorkspace('notes');
		});
	},
	down() {},
});`,
			'0004_integrations': `import { createBillingSchemaMigration, createWebhooksSchemaMigration } from ${source('bootstrap/integrations/schema.ts')};
const parts = [createBillingSchemaMigration('billing', { rls: true }), createWebhooksSchemaMigration('webhooks', { rls: true })];
export default {
	name: '0004_integrations',
	async up(db) { for (const part of parts) await part.up(db); },
	async down() {},
};`,
		},
	});

describe('the accounts of a workspace', () => {
	const database = fixture();

	beforeAll(database.create);

	const app = useApplication({
		app: application,
		root: database.root,
		environment: database.environment,
	});

	afterAll(database.drop);

	beforeEach(() => {
		services = createModuleServices(app.app.context.dependencies);
	});

	const user = (name: string, more: Parameters<typeof app.user>[0] = {}) =>
		app.user({ name, email: `${name.toLowerCase()}@example.test`, ...more });

	/** What the workspace's own queries find of one account, by each way to ask for it. */
	const lookups = (id: number, name: string, workspace = 1) =>
		app.run(
			async () => ({
				find: (await User.find(id))?.get('name') ?? null,
				author: (await Note.query().where({ user_id: id }).with('author').get()).map(
					(note) => note.loaded<User | null>('author')?.get('name') ?? null,
				),
				whereHas: await Note.query()
					.whereHas('author', (author) => author.where({ name }))
					.count(),
				count: await User.where({ id }).count(),
			}),
			{ workspace },
		);

	const directory = {
		call(method: string, path: string, body?: unknown): Promise<TestResponse> {
			const headers = {
				authorization: `Bearer ${DIRECTORY_TOKEN}`,
				'content-type': 'application/scim+json',
			};

			const text = body === undefined ? undefined : JSON.stringify(body);

			switch (method) {
				case 'POST':
					return app.post(`/scim/v2/Users${path}`, text, { headers });
				case 'PATCH':
					return app.patch(`/scim/v2/Users${path}`, text, { headers });
				case 'DELETE':
					return app.delete(`/scim/v2/Users${path}`, { headers });
				default:
					return app.get(`/scim/v2/Users${path}`, { headers });
			}
		},
		create: (email: string) =>
			directory.call('POST', '', {
				schemas: [USER],
				userName: email,
				name: { givenName: 'Dora', familyName: 'Directory' },
				emails: [{ value: email, primary: true }],
			}),
	};

	const onOperations = async <T>(work: (operations: SQL) => Promise<T>): Promise<T> => {
		const operations = new SQL({
			...postgresUrlOptions(String(app.environment.TEST_OPERATIONS_DATABASE_URL)),
			max: 1,
		});

		try {
			return await work(operations);
		} finally {
			await operations.close();
		}
	};

	const change = (as: Awaited<ReturnType<typeof user>>, body: object) =>
		app.actingAs(as).post('/api/v1/workspace/memberships', body);

	test('every query finds a member wherever it registered, and nobody else', async () => {
		const elsewhere = await app.workspace('elsewhere');

		const owner = await user('Olga', { role: 'owner' });

		const guest = await user('Gina', { workspace: elsewhere.id });

		const stranger = await user('Sam', { workspace: elsewhere.id });

		await app.run((db) => enrol(db, guest.id));
		await app.run(async () => {
			await Note.create({ body: 'first', user_id: guest.id });
			await Note.create({ body: 'second', user_id: stranger.id });
		});

		expect(await lookups(guest.id, 'Gina')).toEqual({
			find: 'Gina',
			author: ['Gina'],
			whereHas: 1,
			count: 1,
		});
		expect(await lookups(stranger.id, 'Sam')).toEqual({
			find: null,
			author: [null],
			whereHas: 0,
			count: 0,
		});
		expect(await app.run(() => User.query().count())).toBe(2);
		expect(await app.run(() => User.query().count(), { workspace: elsewhere.id })).toBe(2);

		const assign = (account: number) => app.actingAs(owner).post('/api/v1/assign', { account });

		(await assign(guest.id)).assertOk();
		(await assign(stranger.id)).assertStatus(422);

		(await change(owner, { action: 'remove', userId: guest.id })).assertOk();
		expect(await lookups(guest.id, 'Gina')).toEqual({
			find: null,
			author: [null],
			whereHas: 0,
			count: 0,
		});
		(await assign(guest.id)).assertStatus(422);
		expect((await lookups(guest.id, 'Gina', elsewhere.id)).find).toBe('Gina');
	});

	test('no answer about an account shows its credentials, its lookup or its other workspaces', async () => {
		const owner = await user('Olga', { role: 'owner' });

		const member = await user('Mia', { mfa: true });

		await app.run(() => Note.create({ body: 'first', user_id: member.id }));

		const listed = await app.actingAs(owner).get('/api/v1/people');

		const answers = await app.run(async () => ({
			found: JSON.stringify(await User.find(member.id)),
			author: JSON.stringify(await Note.query().with('author').get()),
			listed: listed.assertOk().text,
		}));

		for (const [name, text] of Object.entries(answers)) {
			expect([name, text.includes('"Mia"')]).toEqual([name, true]);
			for (const column of [
				'workspace_ids',
				'password',
				'email_lookup',
				'mfa_secret',
				'mfa_recovery_codes',
				'mfa_last_totp_step',
			]) {
				expect([name, column, text.includes(column)]).toEqual([name, column, false]);
			}
		}
	});

	test('no action of an administrator makes an existing account a member before it accepts', async () => {
		const elsewhere = await app.workspace('elsewhere');

		const owner = await user('Olga', { role: 'owner' });

		const guest = await user('Gina', { workspace: elsewhere.id });

		const members = async () =>
			(await app.run(() => User.query().orderBy({ column: 'id', direction: 'ASC' }).get())).map(
				(found) => found.get('id'),
			);

		(await directory.create(guest.email)).assertStatus(409);
		for (const action of ['role', 'suspend', 'resume', 'remove']) {
			(
				await change(owner, {
					action,
					userId: guest.id,
					...(action === 'role' ? { role: 'member' } : {}),
				})
			).assertNotFound();
		}

		expect(await members()).toEqual([owner.id]);
		(await change(owner, { action: 'invite', email: guest.email })).assertStatus(202);
		expect(await members()).toEqual([owner.id]);
		expect((await lookups(guest.id, 'Gina')).find).toBeNull();

		(
			await app
				.actingAs(guest)
				.post('/api/v1/auth/workspace-invitation', {}, { headers: { host: 'test.local' } })
		).assertOk();
		expect(await members()).toEqual([owner.id, guest.id]);
		expect((await lookups(guest.id, 'Gina')).find).toBe('Gina');
	});

	test('a directory manages an account it created after an administrator removed the member', async () => {
		const owner = await user('Olga', { role: 'owner' });

		const created = (await directory.create('dora@example.test')).assertStatus(201).json as {
			id: string;
		};

		const [account] = await app.run(() => User.where({ name: 'Dora Directory' }).get());

		const userId = Number(account?.get('id'));

		(await change(owner, { action: 'remove', userId })).assertOk();
		expect((await lookups(userId, 'Dora Directory')).find).toBeNull();

		const listing = (query: string) => directory.call('GET', query);

		for (const query of [
			'',
			`?filter=${encodeURIComponent('emails.value eq "dora@example.test"')}`,
			`?filter=${encodeURIComponent(`id eq "${created.id}"`)}`,
		]) {
			expect((await listing(query)).assertOk().json).toMatchObject({
				totalResults: 1,
				Resources: [
					{ id: created.id, active: true, emails: [{ value: 'dora@example.test', primary: true }] },
				],
			});
		}

		const patch = (value: object) =>
			directory.call('PATCH', `/${created.id}`, {
				schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
				Operations: [{ op: 'replace', value }],
			});

		expect((await patch({ active: false })).assertOk().json).toMatchObject({ active: false });
		expect((await directory.call('GET', `/${created.id}`)).assertOk().json).toMatchObject({
			active: false,
		});
		expect((await patch({ active: true })).assertOk().json).toMatchObject({ active: true });
		(await directory.call('DELETE', `/${created.id}`)).assertStatus(204);
		(await directory.call('GET', `/${created.id}`)).assertNotFound();
		expect((await listing('')).assertOk().json).toMatchObject({ totalResults: 0 });
		// None of it made the account a member again.
		expect((await lookups(userId, 'Dora Directory')).find).toBeNull();
	});

	test('a page of the directory costs the same statements whoever left the workspace', async () => {
		const owner = await user('Olga', { role: 'owner' });

		for (const name of ['ada', 'ben', 'cleo']) {
			(await directory.create(`${name}@example.test`)).assertStatus(201);
		}

		const page = async (query = '') => {
			const { result, statements } = await database.wire.record(() => directory.call('GET', query));

			const { Resources } = result.assertOk().json as { Resources: object[] };

			return { found: Resources.length, statements: statements.length };
		};

		const one = `?filter=${encodeURIComponent('emails.value eq "ada@example.test"')}`;

		const before = [await page(), await page(one)];

		expect(before.map(({ found }) => found)).toEqual([3, 1]);

		for (const account of await app.run(() => User.where({ name: 'Dora Directory' }).get())) {
			(await change(owner, { action: 'remove', userId: Number(account.get('id')) })).assertOk();
		}

		expect([await page(), await page(one)]).toEqual(before);
	});

	/** The scope of the transaction that `db` is in. */
	const scopeOf = async (db: Parameters<typeof openAccount>[0]) => {
		const [scope] = await db.execute<{ workspace: string; account: string }>({
			text: `SELECT current_setting('app.workspace_id', true) AS workspace,
				current_setting('app.account_identifier', true) AS account`,
			params: [],
		});

		return scope;
	};

	/** Workspace 1 has 2,000 members more. */
	const manyMembers = () =>
		onOperations((operations) =>
			operations.unsafe(`
				INSERT INTO users (name, email, email_lookup, password)
					SELECT 'n', 'm' || n, 'm' || n, 'x' FROM generate_series(1, 2000) n;
				INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
					SELECT 1, id, 'member', 'active' FROM users WHERE name = 'n'`),
		);

	/** How many rows of `users` the transaction of `db` reads for `work`. */
	const accountsRead = async (
		db: Parameters<typeof openAccount>[0],
		work: () => Promise<unknown>,
	) => {
		const read = async () => {
			const [accounts] = await db.execute<{ read: string }>({
				text: `SELECT seq_tup_read + idx_tup_fetch AS read FROM pg_stat_xact_user_tables
					WHERE relname = 'users'`,
				params: [],
			});

			return Number(accounts?.read);
		};

		const before = await read();

		await work();

		return (await read()) - before;
	};

	test('a page of the member list reads the accounts of that page alone', async () => {
		await user('Mia');
		await manyMembers();

		await app.run(async (db) => {
			const read = await accountsRead(db, async () => {
				expect((await services.workspaces.members({ limit: 10 })).length).toBe(10);
			});

			expect(read).toBeLessThanOrEqual(20);
		});
	});

	test('a page of the directory reads its own accounts alone, also of those who left', async () => {
		const owner = await user('Olga', { role: 'owner' });

		for (const name of ['ada', 'ben', 'cleo']) {
			(await directory.create(`${name}@example.test`)).assertStatus(201);
		}

		for (const account of await app.run(() => User.where({ name: 'Dora Directory' }).get())) {
			(await change(owner, { action: 'remove', userId: Number(account.get('id')) })).assertOk();
		}

		await manyMembers();

		for (const [query, found] of [
			['', 3],
			[`?filter=${encodeURIComponent('emails.value eq "ada@example.test"')}`, 1],
		] as const) {
			const { result, statements, parameters } = await database.wire.record(() =>
				directory.call('GET', query),
			);

			expect(result.assertOk().json).toMatchObject({ totalResults: found });

			// What the request asked of the directory, once more in a transaction that counts.
			const asked = statements
				.map((text, index) => ({ text, params: [...(parameters[index] ?? [])] }))
				.filter(({ text }) => text.includes('auth_scim_profiles'));

			const rows: number[] = [];

			const read = await app.run((db) =>
				accountsRead(db, async () => {
					for (const statement of asked) {
						rows.push((await db.execute(statement)).length);
					}

					expect(await scopeOf(db)).toEqual({ workspace: '1', account: '' });
				}),
			);

			expect(rows).toEqual([1, found]);
			expect(read).toBeGreaterThan(0);
			expect(read).toBeLessThanOrEqual(20);
		}
	});

	test('removing a member leaves the scope of its transaction as it was', async () => {
		const owner = await user('Olga', { role: 'owner' });

		const [gina, mia] = [await user('Gina'), await user('Mia')];

		const actor = {
			id: owner.id,
			isActive: true,
			authVersion: 0,
			mfaEnabled: true,
			emailVerifiedAt: new Date(),
		};

		await app.run(async (db) => {
			const remove = async (userId: number) => {
				expect(await changeWorkspaceMember(db, actor, { action: 'remove', userId })).toBe(true);
				expect(await User.find(userId)).toBeNull();
			};

			await remove(gina.id);
			expect(await scopeOf(db)).toEqual({ workspace: '1', account: '' });

			await openAccount(db, owner.id);
			await remove(mia.id);
			expect(await scopeOf(db)).toEqual({ workspace: '1', account: String(owner.id) });
		});
	});

	test('a pending membership leaves the scope of its account as it was', async () => {
		const elsewhere = await app.workspace('elsewhere');

		const guest = await user('Gina', { workspace: elsewhere.id });

		await app.run(async (db) => {
			const account = await db.transaction(async (child) => {
				await child.execute({
					text: "SELECT set_config('app.workspace_id', '', true), set_config('app.account_identifier', $1, true)",
					params: [String(guest.id)],
				});
				await addPendingMember(child, 1, guest.id);

				return scopeOf(child);
			});

			expect(account).toEqual({ workspace: '', account: String(guest.id) });
		});
		expect((await lookups(guest.id, 'Gina')).find).toBe('Gina');
	});

	describe('deleting a workspace', () => {
		/** A row of the workspace in each table, by what the statement needs: `$1` it, `$2` a member. */
		const ROWS: Readonly<Record<string, string>> = {
			api_tokens:
				"INSERT INTO api_tokens (workspace_id, user_id, name, token_hash) VALUES ($1, $2, 'one', 'hash')",
			audit_log:
				"INSERT INTO audit_log (workspace_id, user_id, action, subject_type) VALUES ($1, $2, 'seen', 'note')",
			auth_external_identities: `INSERT INTO auth_external_identities (workspace_id, user_id, binding_key, provider_key)
				VALUES ($1, $2, 'sso:${'a'.repeat(64)}', '${'b'.repeat(64)}')`,
			auth_passkey_challenges: `INSERT INTO auth_passkey_challenges (workspace_id, user_id, id, purpose, auth_version, expires_at)
				VALUES ($1, $2, 'challenge', 'session', 0, now())`,
			auth_scim_profiles: `INSERT INTO auth_scim_profiles (workspace_id, user_id, id, user_name, user_name_key, name)
				VALUES ($1, $2, gen_random_uuid(), 'mia', 'mia', '{}')`,
			workspace_invitations: `INSERT INTO workspace_invitations (workspace_id, email, email_lookup, role, created_at, expires_at)
				SELECT $1, 'new', 'new', 'member', now(), now() + interval '1 day' FROM users WHERE id = $2`,
			workspace_removals:
				'INSERT INTO workspace_removals (workspace_id, user_id, removed_at) VALUES ($1, $2, now())',
			strata_outbox_event: `WITH event AS (
					INSERT INTO strata_outbox_event (workspace_id, id, name, version, payload, created_at, publication_token)
						VALUES ($1, 'event', 'note.seen', 1, '{}', 1, 'token') RETURNING id
				) INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at)
					SELECT event.id, 'mail', 'pending', 3, 1 FROM event, users WHERE users.id = $2`,
			stripe_customer: `INSERT INTO stripe_customer (workspace_id, stripe_customer_id)
				SELECT $1, 'cus_1' FROM users WHERE id = $2`,
			subscription: `INSERT INTO subscription (workspace_id, stripe_customer_id, stripe_subscription_id, status, stripe_event_time)
				SELECT $1, 'cus_1', 'sub_1', 'active', now() FROM users WHERE id = $2`,
			stripe_webhook_event: `INSERT INTO stripe_webhook_event (workspace_id, stripe_customer_id, id, event_type)
				SELECT $1, 'cus_1', 'evt_1', 'paid' FROM users WHERE id = $2`,
			webhooks: `INSERT INTO webhooks (workspace_id, id, url, events)
				SELECT $1, 1, 'https://hooks.example.test', '[]' FROM users WHERE id = $2`,
			webhook_deliveries: `INSERT INTO webhook_deliveries (workspace_id, webhook_id, delivery_id, event, outcome)
				SELECT $1, 1, 'delivery', 'note.seen', 'delivered' FROM users WHERE id = $2`,
			notes: "INSERT INTO notes (workspace_id, user_id, id, body) VALUES ($1, $2, 1, 'first')",
			note_links:
				'INSERT INTO note_links (workspace_id, note_id) SELECT $1, 1 FROM users WHERE id = $2',
		};

		/** The rows of a workspace in every table of the database that names one. */
		async function rowsOf(db: SQL, workspace: number): Promise<Record<string, number>> {
			const columns = await db.unsafe<{ table: string; column: string }[]>(`
				SELECT DISTINCT c.relname AS table, a.attname AS column
				FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
				WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
					AND (a.attname = 'workspace_id' OR EXISTS (
						SELECT 1 FROM pg_constraint f WHERE f.conrelid = c.oid AND f.contype = 'f'
							AND f.confrelid = 'workspaces'::regclass AND a.attnum = ANY (f.conkey)))`);

			const rows: Record<string, number> = {};

			for (const { table, column } of columns) {
				const [found] = await db.unsafe<{ count: number }[]>(
					`SELECT count(*)::int AS count FROM "${table}" WHERE "${column}" = $1`,
					[workspace],
				);

				rows[table] = found?.count ?? 0;
			}

			return rows;
		}

		test.each(['TEST_MIGRATION_DATABASE_URL', 'TEST_OPERATIONS_DATABASE_URL'])(
			'takes every row of it and leaves the accounts, on the login of %s',
			async (login) => {
				const closed = await app.workspace('closed');

				const alone = await user('Ada', { workspace: closed.id });

				const member = await user('Mia');

				await app.run((db) => enrol(db, member.id), { workspace: closed.id });

				const operations = new SQL({
					...postgresUrlOptions(String(app.environment.TEST_OPERATIONS_DATABASE_URL)),
					max: 1,
				});

				const deleting = new SQL({
					...postgresUrlOptions(String(app.environment[login])),
					max: 1,
				});

				try {
					for (const statement of Object.values(ROWS)) {
						await operations.unsafe(statement, [closed.id, member.id]);
					}

					const rows = await rowsOf(operations, closed.id);

					// A new table with a workspace needs a row above.
					expect(Object.keys(rows).filter((table) => rows[table] === 0)).toEqual([]);
					expect(rows.workspace_memberships).toBe(2);

					const kept = await rowsOf(operations, 1);

					await expect(
						app.run((db) =>
							db.execute({ text: 'DELETE FROM workspaces WHERE id = $1', params: [closed.id] }),
						),
					).rejects.toMatchObject({ cause: { errno: '42501' } });
					expect(await rowsOf(operations, closed.id)).toEqual(rows);

					await deleting.unsafe('DELETE FROM workspaces WHERE id = $1', [closed.id]);

					expect(Object.values(await rowsOf(operations, closed.id)).some(Boolean)).toBeFalse();
					expect(await rowsOf(operations, 1)).toEqual(kept);
					expect([...(await operations.unsafe('SELECT 1 FROM strata_outbox_delivery'))]).toEqual(
						[],
					);
					expect([
						...(await operations.unsafe('SELECT id, workspace_ids::text FROM users ORDER BY id')),
					]).toEqual([
						{ id: alone.id, workspace_ids: '{}' },
						{ id: member.id, workspace_ids: '{1}' },
					]);

					// Both sign in elsewhere; what a workspace shows still needs a membership.
					for (const [{ email, password }, answer] of [
						[member, { id: member.id, workspace: { id: 1, role: 'member' } }],
						[alone, { id: alone.id, workspace: { id: 1, role: null } }],
					] as const) {
						const { token } = (
							await app.post('/api/v1/auth/tokens', { email, password })
						).assertOk().json as { token: string };

						const me = await app.get('/api/v1/auth/me', {
							headers: { authorization: `Bearer ${token}` },
						});

						expect(me.assertOk().json).toMatchObject(answer);
					}
				} finally {
					await deleting.close();
					await operations.close();
				}
			},
		);
	});

	const during = (
		statement: string,
		request: () => Promise<TestResponse>,
		meanwhile?: Parameters<typeof duringTransaction>[3],
	) =>
		duringTransaction(app.environment.TEST_OPERATIONS_DATABASE_URL, statement, request, meanwhile);

	test('a directory change finds nothing when its account was deleted before it', async () => {
		const { id } = (await directory.create('dora@example.test')).assertStatus(201).json as {
			id: string;
		};

		const [account] = await app.run(() => User.where({ name: 'Dora Directory' }).get());

		const { waited, answer } = await during(
			`DELETE FROM users WHERE id = ${account?.get('id')}`,
			() => directory.call('DELETE', `/${id}`),
		);

		expect(waited).toBeTrue();
		expect(answer.assertNotFound().json).toMatchObject({ detail: 'Resource not found.' });
	});

	test('removing somebody who is no member writes nothing', async () => {
		const owner = await user('Olga', { role: 'owner' });

		const guest = await user('Mia');

		// Removed once and invited again.
		(await change(owner, { action: 'remove', userId: guest.id })).assertOk();
		(await change(owner, { action: 'invite', email: guest.email })).assertStatus(202);

		const { waited, answer } = await during('LOCK TABLE workspace_removals IN SHARE MODE', () =>
			change(owner, { action: 'remove', userId: guest.id }),
		);

		expect({ waited, status: answer.status }).toEqual({ waited: false, status: 404 });
	});

	/**
	 * Holding an account, a flow may want its memberships, tokens and profile. So no flow may wait
	 * for the account while it holds one of those, or two of them could wait for each other. Deleting
	 * a workspace cannot follow that order, so the flows of a suspended workspace end before it.
	 */
	describe('a flow that locks an account', () => {
		const HELD = [
			'workspace_memberships',
			'workspace_removals',
			'auth_scim_profiles',
			'sessions',
			'api_tokens',
		];

		interface Actors {
			readonly account: Awaited<ReturnType<typeof user>>;
			/** The two signed in. */
			readonly owner: ReturnType<typeof app.actingAs>;
			readonly member: ReturnType<typeof app.actingAs>;
			readonly profile: string;
		}

		// Named here, because a client finds no host for a suspended workspace.
		const host = { headers: { host: 'test.local' } };

		const remove = ({ owner, account }: Pick<Actors, 'owner' | 'account'>) =>
			owner.post('/api/v1/workspace/memberships', { action: 'remove', userId: account.id }, host);

		const accept = ({ member }: Pick<Actors, 'member'>) =>
			member.post('/api/v1/auth/workspace-invitation', {}, host);

		const patch = (profile: string, active: boolean) =>
			directory.call('PATCH', `/${profile}`, {
				schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
				Operations: [{ op: 'replace', value: { active } }],
			});

		const flows: Readonly<Record<string, (actors: Actors) => Promise<TestResponse>>> = {
			'a sign-in with a token': ({ account: { email, password } }) =>
				app.post('/api/v1/auth/tokens', { email, password }),
			'a sign-in with a session': ({ account: { email, password } }) =>
				app.post('/api/v1/auth/login', { email, password }),
			'accepting an invitation': accept,
			'a removal by an administrator': remove,
			'a suspension by the directory': ({ profile }) => patch(profile, false),
			'a deletion by the directory': ({ profile }) => directory.call('DELETE', `/${profile}`),
		};

		/** The member was removed once before, so the row that records it exists. */
		const actors = async (accepted: boolean): Promise<Actors> => {
			const account = await user('Mia');

			const owner = app.actingAs(await user('Olga', { role: 'owner' }));

			const member = app.actingAs(account);

			const profile = crypto.randomUUID();

			(await member.get('/api/v1/auth/me')).assertOk();

			await app.run((db) =>
				db.execute({
					text: `INSERT INTO auth_scim_profiles (id, workspace_id, user_id, user_name, user_name_key, name)
						VALUES ($1, 1, $2, 'mia', 'mia', '{}')`,
					params: [profile, account.id],
				}),
			);

			(await remove({ owner, account })).assertOk();
			(
				await owner.post('/api/v1/workspace/memberships', {
					action: 'invite',
					email: account.email,
				})
			).assertStatus(202);

			if (accepted) {
				(await accept({ member })).assertOk();
			}

			return { account, owner, member, profile };
		};

		test.each(Object.entries(flows))(
			'holds no other row of it while it waits: %s',
			async (name, flow) => {
				const found = await actors(name !== 'accepting an invitation');

				const { waited, answer } = await during(
					`SELECT 1 FROM users WHERE id = ${found.account.id} FOR UPDATE`,
					() => flow(found),
					async (tx) => {
						for (const table of HELD) {
							await tx.unsafe(`SELECT 1 FROM ${table} WHERE user_id = $1 FOR UPDATE NOWAIT`, [
								found.account.id,
							]);
						}
					},
				);

				expect(waited).toBeTrue();
				expect(answer.status).toBeLessThan(300);
			},
		);

		test.each(Object.entries(flows))(
			'is refused at once in a suspended workspace: %s',
			async (name, flow) => {
				const found = await actors(name !== 'accepting an invitation');

				await onOperations((operations) =>
					operations.unsafe("UPDATE workspaces SET status = 'suspended' WHERE id = 1"),
				);

				const { waited, answer } = await during(
					`SELECT 1 FROM users WHERE id = ${found.account.id} FOR UPDATE`,
					() => flow(found),
				);

				expect({ waited, status: answer.status }).toEqual({
					waited: false,
					status: name.endsWith('by the directory') ? 401 : 403,
				});
			},
		);
	});
});
