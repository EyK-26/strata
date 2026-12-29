import { describe, expect, test } from 'bun:test';

import { type Server, SQL } from 'bun';

import { createScimAuthenticator } from '#core/auth/scimAuthMiddleware';
import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import type { LogContext } from '#core/logging/logger';
import { AuthEvents } from '#core/security/securityEvents';
import {
	grantPostgresAppRolePrivileges,
	quoteSqlIdentifier,
} from '#core/workspace/enableWorkspaceRls';

import { defineAccountDirectory } from '../../src/bootstrap/auth/accountDirectory';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { createScimHandler } from '../../src/bootstrap/auth/scim';
import { createHttpPersistence } from '../../src/bootstrap/httpPersistence';
import type { BusinessRouteHandler } from '../../src/bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '../../src/bootstrap/persistenceInvocation';
import { writeRouteRecord } from '../../src/bootstrap/routeRecord';
import { User } from '../helpers/definedUser';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { withMigrationPostgres } from '../helpers/migrationPostgres';
import { createNativePersistenceApplication } from '../helpers/nativePersistenceApplication';
import { serve } from '../helpers/openServer';
import { openingRoute } from '../helpers/openingRoute';
import { record } from '../helpers/routeRules';

const origin = 'https://directory.example.test';

const base = `${origin}/scim/v2`;

const userSchema = 'urn:ietf:params:scim:schemas:core:2.0:User';

const listSchema = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';

const errorSchema = 'urn:ietf:params:scim:api:messages:2.0:Error';

const patchSchema = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

const media = 'application/scim+json';

/** The account schema with two workspaces, and the login the application runs as. */
async function installFixture(admin: SQL, runtime: URL, rls: boolean) {
	await createAccountSchemaMigration('0001_account_schema', { rls }).up(admin);

	if (!rls) {
		await admin.unsafe('CREATE TABLE workspaces (id INTEGER PRIMARY KEY, slug TEXT NOT NULL)');
	}

	await admin.unsafe("INSERT INTO workspaces (id, slug) VALUES (1, 'north'), (2, 'south')");
	await grantPostgresAppRolePrivileges(admin, {
		database: runtime.pathname.slice(1),
		role: runtime.username,
		rls,
	});
	await admin.unsafe(`GRANT SELECT ON workspaces TO ${quoteSqlIdentifier(runtime.username)}`);
}

interface RequestOptions {
	body?: unknown;
	headers?: Record<string, string>;
	token?: string;
	handler?: BusinessRouteHandler;
}

const route = record({ audience: 'scim', tokens: 'admit' });

function scimRequest(run: ReturnType<typeof createHttpPersistence>, handler: BusinessRouteHandler) {
	return (method: string, url: string, options: RequestOptions = {}) =>
		run(
			new Request(`${base}${url}`, {
				method,
				headers: {
					authorization: `Bearer ${options.token ?? 'north-fixture'}`,
					'content-type': media,
					...options.headers,
				},
				body: options.body === undefined ? undefined : JSON.stringify(options.body),
			}),
			openingRoute(options.handler ?? handler),
			route,
		);
}

type Fixture = {
	admin: SQL;
	request: ReturnType<typeof scimRequest>;
	/** A server with the handler on the path of one user, as an application mounts it. */
	serveUser: () => Server<unknown>;
	events: LogContext[];
	/** The stored lookup of an address, and the address of a stored value. */
	lookupOf: (email: string) => string;
	reveal: (stored: unknown) => string;
};

const keys = { KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

function withScim(rls: boolean, encryptEmail: boolean, work: (fixture: Fixture) => Promise<void>) {
	return withMigrationPostgres(async ({ url, runtimeUrl }) => {
		const admin = new SQL({ url, max: 1 });

		try {
			await installFixture(admin, new URL(runtimeUrl), rls);

			const definition = defineAccountDirectory({ model: User, encryptEmail, workspaces: rls });

			const emails = definition.bindEmails(keys);

			const owner = await createNativePersistenceApplication({
				main: { url: runtimeUrl, max: 2 },
				models: [User],
				accounts: { model: User, encryptEmail, emailWhere: emails.emailWhere },
				fieldKeys: () => resolveFieldEncryptionKeyring(keys)?.keyring,
			});

			try {
				const events: LogContext[] = [];

				const record = (_message: string, context?: LogContext) => {
					if (context) {
						events.push(context);
					}
				};

				const options = {
					appUrl: origin,
					definition,
					accounts: definition.bindAccounts(keys, 'scim-fixture-pepper'),
					events: new AuthEvents({ info: record, warn: record }),
				};

				const run = createHttpPersistence(createPersistenceInvocation(owner.application), {
					workspaces: rls,
					production: true,
					allowWorkspaceDevHeaders: false,
					metadata: () => {
						throw new Error('SCIM uses its own authentication metadata.');
					},
					scim: createScimAuthenticator({
						resolveToken: (token) =>
							new Map([
								['north-fixture', 1],
								['south-fixture', 2],
							]).get(token) ?? null,
						resolveWorkspace: async (database, id) => {
							const [workspace] = await database.execute<{ id: number; slug: string }>({
								text: 'SELECT id, slug FROM workspaces WHERE id = $1',
								params: [id],
							});

							return workspace ?? null;
						},
					}),
				});

				const handler = createScimHandler(options);

				await work({
					admin,
					request: scimRequest(run, handler),
					serveUser() {
						const mounted = (request: Request) => run(request, openingRoute(handler), route);

						writeRouteRecord(mounted, route);

						return serve({ routes: { '/scim/v2/Users/:id': mounted } });
					},
					events,
					lookupOf: (email) => emails.storedEmailColumns(email).email_lookup ?? email,
					reveal: (stored) => emails.revealEmail(String(stored)),
				});
			} finally {
				await owner.close();
			}
		} finally {
			await admin.close();
		}
	}, 'scim_provisioning');
}

function profile(input: Record<string, unknown>) {
	return { schemas: [userSchema], ...input };
}

function patch(...Operations: unknown[]) {
	return { schemas: [patchSchema], Operations };
}

async function scimJson(response: Response, status: number) {
	expect(response.status).toBe(status);
	expect(response.headers.get('content-type')).toBe(media);
	expect(response.headers.get('cache-control')).toBe('no-store');
	const body = await response.json();

	if (!isRecord(body)) {
		throw new Error('Expected a SCIM object.');
	}

	return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function scimUser(
	response: Response,
	status: number,
): Promise<Record<string, unknown> & { id: string; meta: { version: string; created: string } }> {
	const body = await scimJson(response, status);

	const { id, meta } = body;

	if (typeof id !== 'string' || !isRecord(meta)) {
		throw new Error('Expected a SCIM user ID and metadata.');
	}

	const { version, created } = meta;

	if (typeof version !== 'string' || typeof created !== 'string') {
		throw new Error('Expected a versioned SCIM user.');
	}

	return { ...body, id, meta: { ...meta, version, created } };
}

async function scimError(response: Response, status: number, detail: string, scimType?: string) {
	expect(await scimJson(response, status)).toEqual({
		schemas: [errorSchema],
		status: String(status),
		detail,
		...(scimType === undefined ? {} : { scimType }),
	});
}

function event(action: string, outcome = 'success') {
	return { event: `auth.${action}`, outcome, mechanism: 'scim' };
}

/** Writes through a profile that the directory does not manage. */
async function expectNoAccount(request: Fixture['request'], profileId: string) {
	for (const [method, body] of [
		['PATCH', patch({ op: 'replace', path: 'active', value: false })],
		['PUT', profile({ userName: 'taken-over@example.test' })],
		['DELETE', undefined],
	] as const) {
		await scimError(await request(method, `/Users/${profileId}`, { body }), 404, missingResource);
	}
}

const unavailableIdentifier = 'A supplied identifier is unavailable.';

const missingResource = 'Resource not found.';

const unknownId = '11111111-1111-4111-8111-111111111111';

describe.each([false, true])('with encryptEmail %s', (encryptEmail) => {
	test('SCIM discovery returns canonical capability locations and method contracts', () =>
		withScim(false, encryptEmail, async ({ request, events, serveUser }) => {
			const service = await scimJson(await request('GET', '/SERVICEPROVIDERCONFIG/'), 200);

			expect(service).toMatchObject({
				patch: { supported: true },
				bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
				filter: { supported: true, maxResults: 200 },
				changePassword: { supported: false },
				sort: { supported: false },
				etag: { supported: true },
				authenticationSchemes: [{ type: 'oauthbearertoken', primary: true }],
				meta: { resourceType: 'ServiceProviderConfig', location: `${base}/ServiceProviderConfig` },
			});
			const schemaEntry = await scimJson(
				await request('GET', `/Schemas/${encodeURIComponent(userSchema)}`),
				200,
			);

			const resourceType = await scimJson(await request('GET', '/ResourceTypes/User'), 200);

			expect(schemaEntry).toMatchObject({
				id: userSchema,
				name: 'User',
				meta: { location: `${base}/Schemas/${userSchema}` },
			});
			expect(schemaEntry.attributes).toContainEqual({
				name: 'userName',
				type: 'string',
				required: true,
				uniqueness: 'server',
			});
			expect(resourceType).toMatchObject({
				id: 'User',
				endpoint: '/Users',
				schema: userSchema,
				meta: { location: `${base}/ResourceTypes/User` },
			});

			for (const [path, entry] of [
				['/Schemas', schemaEntry],
				['/ResourceTypes', resourceType],
			] as const) {
				expect(await scimJson(await request('GET', path), 200)).toEqual({
					schemas: [listSchema],
					totalResults: 1,
					startIndex: 1,
					itemsPerPage: 1,
					Resources: [entry],
				});
			}

			for (const [path, allow] of [
				['/Schemas', 'GET, HEAD'],
				['/Users', 'GET, HEAD, POST'],
				['/Users/11111111-1111-4111-8111-111111111111', 'GET, HEAD, PUT, PATCH, DELETE'],
			] as const) {
				const reply = await request('OPTIONS', path);

				expect(reply.headers.get('allow')).toBe(allow);
				await scimError(reply, 405, 'Method not allowed for this resource.');
			}

			await scimError(await request('GET', '/Unknown'), 404, missingResource);
			await scimError(
				await request('GET', '/Users/%'),
				400,
				'Invalid resource path.',
				'invalidPath',
			);

			// Through a server, Bun matches the path to the route of one user.
			const server = serveUser();

			try {
				await scimError(
					await fetch(new URL('/scim/v2/Users/%', server.url), {
						headers: { authorization: 'Bearer north-fixture' },
					}),
					400,
					'Invalid resource path.',
					'invalidPath',
				);
			} finally {
				await server.stop(true);
			}

			expect(events).toEqual([]);
		}));

	test('SCIM RLS provisioning scopes reads, rolls back identifier conflicts and revokes only managed credentials', () =>
		withScim(true, encryptEmail, async ({ admin, request, events, lookupOf, reveal }) => {
			const create = await request('POST', '/Users', {
				body: profile({
					userName: 'NorthUser',
					name: { givenName: 'Avery', familyName: 'Example' },
					emails: [{ value: 'avery@example.test', type: 'work' }],
					externalId: 'north-id',
				}),
			});

			const user = await scimUser(create, 201);

			const path = `/Users/${user.id}`;

			const tag = user.meta.version;

			expect(user).toMatchObject({
				schemas: [userSchema],
				userName: 'NorthUser',
				active: true,
				externalId: 'north-id',
				name: { givenName: 'Avery', familyName: 'Example', formatted: 'Avery Example' },
				displayName: 'Avery Example',
				emails: [{ value: 'avery@example.test', primary: true, type: 'work' }],
			});
			expect(create.headers.get('location')).toBe(`${base}${path}`);
			expect(create.headers.get('etag')).toBe(tag);
			expect(
				(await request('HEAD', path, { headers: { 'if-none-match': `W/${tag}` } })).status,
			).toBe(304);
			const cached = await request('GET', path, { headers: { 'if-none-match': tag } });

			expect(cached.status).toBe(304);
			expect(cached.headers.get('etag')).toBe(tag);
			expect(await cached.text()).toBe('');
			expect(
				await scimJson(
					await request('GET', path, { headers: { 'if-none-match': '"other"' } }),
					200,
				),
			).toEqual(user);
			const south = await scimUser(
				await request('POST', '/Users', {
					token: 'south-fixture',
					body: profile({ userName: 'south@example.test' }),
				}),
				201,
			);

			for (const filter of [
				'userName eq "NORTHUSER"',
				'emails.value eq "AVERY@example.test"',
				'externalId eq "north-id"',
				`id eq "${user.id}"`,
			]) {
				const find = `/Users?filter=${encodeURIComponent(filter)}`;

				expect(await scimJson(await request('GET', find), 200)).toEqual({
					schemas: [listSchema],
					startIndex: 1,
					totalResults: 1,
					itemsPerPage: 1,
					Resources: [user],
				});
				expect(
					await scimJson(await request('GET', find, { token: 'south-fixture' }), 200),
				).toMatchObject({ totalResults: 0, itemsPerPage: 0, Resources: [] });
			}

			const [account]: { id: number }[] =
				await admin`SELECT id FROM users WHERE email_lookup = ${lookupOf('avery@example.test')}`;

			for (const [query, startIndex, totalResults] of [
				['filter=id%20eq%20%22invalid%22', 1, 0],
				// The id of the account is not its address.
				[`filter=${encodeURIComponent(`emails.value eq "${account?.id}"`)}`, 1, 0],
				['startIndex=2', 2, 1],
				['count=0', 1, 1],
			] as const) {
				expect(await scimJson(await request('GET', `/Users?${query}`), 200)).toEqual({
					schemas: [listSchema],
					startIndex,
					totalResults,
					itemsPerPage: 0,
					Resources: [],
				});
			}

			await scimError(await request('GET', path, { token: 'south-fixture' }), 404, missingResource);
			await scimError(
				await request('GET', '/Users/11111111-1111-4111-8111-111111111111'),
				404,
				missingResource,
			);
			await scimError(
				await request('PATCH', path, {
					headers: { 'if-match': '"old"' },
					body: patch({ op: 'replace', path: 'active', value: false }),
				}),
				412,
				'The resource has changed.',
			);
			await scimError(
				await request('PUT', path, {
					body: profile({ id: south.id, userName: 'ignored@example.test' }),
				}),
				400,
				'id is read-only.',
				'mutability',
			);
			await scimError(
				await request('POST', '/Users', {
					body: profile({ userName: 'conflict@example.test', externalId: 'north-id' }),
				}),
				409,
				unavailableIdentifier,
				'uniqueness',
			);

			const [north] = await admin.unsafe<{ id: number }[]>(
				'SELECT id FROM users WHERE email_lookup = $1',
				[lookupOf('avery@example.test')],
			);

			const [other] = await admin.unsafe<{ id: number }[]>(
				'SELECT id FROM users WHERE email_lookup = $1',
				[lookupOf('south@example.test')],
			);

			if (!north || !other) {
				throw new Error('Expected two provisioned accounts.');
			}

			const addresses: { email: string }[] = await admin.unsafe('SELECT email FROM users');

			expect(addresses.map(({ email }) => reveal(email)).sort()).toEqual([
				'avery@example.test',
				'south@example.test',
			]);
			expect([
				...(await admin.unsafe(
					'SELECT workspace_id, user_id, role, status FROM workspace_memberships ORDER BY workspace_id',
				)),
			]).toEqual([
				{ workspace_id: 1, user_id: north.id, role: 'member', status: 'active' },
				{ workspace_id: 2, user_id: other.id, role: 'member', status: 'active' },
			]);
			await admin.unsafe("INSERT INTO workspace_memberships VALUES (2,$1,'member','active')", [
				north.id,
			]);
			expect((await request('GET', path, { headers: { 'if-none-match': tag } })).status).toBe(304);
			await admin.unsafe(
				"INSERT INTO sessions (id, user_id) VALUES ('north-session',$1),('south-session',$2)",
				[north.id, other.id],
			);
			await admin.unsafe(
				"INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash) VALUES ('reset',$1,'north-link'),('reset',$2,'south-link')",
				[north.id, other.id],
			);
			await admin.unsafe(
				"INSERT INTO api_tokens (id, workspace_id, user_id, name, token_hash) VALUES (1,1,$1,'n','own-token'),(2,2,$1,'n','other-workspace-token'),(3,2,$2,'n','south-token')",
				[north.id, other.id],
			);
			await admin.unsafe('UPDATE users SET email_verified_at = CURRENT_TIMESTAMP WHERE id = $1', [
				north.id,
			]);

			// Another workspace's profile, and none.
			for (const id of [south.id, unknownId]) {
				await expectNoAccount(request, id);
			}

			// The version follows the account, which was verified since.
			await scimError(
				await request('PUT', path, {
					headers: { 'if-match': tag },
					body: profile({ userName: 'NorthUser' }),
				}),
				412,
				'The resource has changed.',
			);
			const current = await scimUser(await request('GET', path), 200);

			const replacement = await scimUser(
				await request('PUT', path, {
					headers: { 'if-match': current.meta.version },
					body: profile({
						id: user.id,
						userName: 'NorthUser',
						name: { formatted: 'Renamed' },
						emails: [{ value: 'new@example.test' }],
					}),
				}),
				200,
			);

			expect(replacement).toMatchObject({
				active: true,
				name: { formatted: 'Renamed' },
				displayName: 'Renamed',
				emails: [{ value: 'new@example.test', primary: true }],
			});
			expect(replacement.externalId).toBeUndefined();
			expect(replacement.meta.version).not.toBe(tag);
			expect(replacement.meta.created).toBe(user.meta.created);
			expect([...(await admin.unsafe('SELECT id FROM api_tokens ORDER BY id'))]).toEqual([
				{ id: 3 },
			]);
			expect([...(await admin.unsafe('SELECT id FROM sessions ORDER BY id'))]).toEqual([
				{ id: 'south-session' },
			]);
			// A link mailed to the earlier address ends with it.
			expect([...(await admin.unsafe('SELECT token_hash FROM auth_one_time_tokens'))]).toEqual([
				{ token_hash: 'south-link' },
			]);
			const [moved] = await admin.unsafe<{ email: string; [column: string]: unknown }[]>(
				'SELECT email, email_lookup, auth_version, email_verified_at, session_valid_after IS NOT NULL AS session_revoked FROM users WHERE id = $1',
				[north.id],
			);

			expect([{ ...moved, email: reveal(moved?.email) }] as object[]).toEqual([
				{
					email: 'new@example.test',
					email_lookup: lookupOf('new@example.test'),
					auth_version: 1,
					email_verified_at: null,
					session_revoked: true,
				},
			]);
			expect(
				await scimJson(
					await request('PATCH', path, {
						body: patch({ op: 'replace', path: 'active', value: true }),
					}),
					200,
				),
			).toEqual(replacement);

			for (const active of [false, true]) {
				const toggle = () =>
					request('PATCH', path, { body: patch({ op: 'replace', path: 'active', value: active }) });

				// A change repeated at once is one change: one session revocation and one event.
				for (const response of await Promise.all([toggle(), toggle()])) {
					expect((await scimJson(response, 200)).active).toBe(active);
				}
			}

			const removed = await request('DELETE', path, { headers: { 'if-match': '*' } });

			expect(removed.status).toBe(204);
			expect(await removed.text()).toBe('');
			await scimError(await request('DELETE', path), 404, missingResource);
			await expectNoAccount(request, user.id);
			expect(await scimJson(await request('GET', '/Users'), 200)).toEqual({
				schemas: [listSchema],
				totalResults: 0,
				itemsPerPage: 0,
				startIndex: 1,
				Resources: [],
			});
			expect([
				...(await admin.unsafe(
					'SELECT u.is_active, u.auth_version, p.deleted_at IS NOT NULL AS deleted FROM users u JOIN auth_scim_profiles p ON p.user_id = u.id WHERE u.id = $1',
					[north.id],
				)),
			]).toEqual([{ is_active: false, auth_version: 4, deleted: true }]);
			expect([
				...(await admin.unsafe('SELECT is_active, auth_version FROM users WHERE id = $1', [
					other.id,
				])),
			]).toEqual([{ is_active: true, auth_version: 0 }]);
			expect(events).toEqual([
				event('provisioning'),
				event('provisioning'),
				event('account-email-change'),
				event('account-suspension'),
				event('account-reactivation'),
				event('account-deletion'),
			]);
		}));

	test('a listing is paged in one order and refuses a page that is not a whole number', () =>
		withScim(true, encryptEmail, async ({ request }) => {
			for (const name of ['first', 'second', 'third']) {
				await scimUser(
					await request('POST', '/Users', {
						body: profile({ userName: `${name}@example.test` }),
					}),
					201,
				);
			}

			const page = async (query: string) => {
				const body = await scimJson(await request('GET', `/Users?${query}`), 200);

				const resources = body.Resources as { id: string }[];

				return { startIndex: body.startIndex, ids: resources.map(({ id }) => id) };
			};

			const all = (await page('')).ids;

			expect(all).toEqual(all.toSorted());
			expect(await page('startIndex=2&count=1')).toEqual({ startIndex: 2, ids: [all[1] ?? ''] });
			expect(await page('startIndex=0&count=-1')).toEqual({ startIndex: 1, ids: [] });

			for (const query of ['startIndex=abc', 'count=2.5', 'startIndex=99999999999999999999']) {
				await scimError(
					await request('GET', `/Users?${query}`),
					400,
					'startIndex and count must be integers.',
					'invalidValue',
				);
			}
		}));

	test('a user that a directory creates inactive stays inactive and holds nothing', () =>
		withScim(false, encryptEmail, async ({ admin, request }) => {
			const created = await request('POST', '/Users', {
				body: profile({ userName: 'inactive@example.test', active: false }),
			});

			const user = await scimUser(created, 201);

			expect(user.active).toBe(false);
			expect(created.headers.getSetCookie()).toEqual([]);
			expect((await scimJson(await request('GET', `/Users/${user.id}`), 200)).active).toBe(false);
			expect([
				...(await admin.unsafe('SELECT is_active, auth_version, password FROM users')),
			]).toEqual([{ is_active: false, auth_version: 0, password: '' }]);
		}));

	test('SCIM without RLS rolls back failed lifecycle writes and reports an unavailable directory', () =>
		withScim(false, encryptEmail, async ({ admin, request, events, reveal }) => {
			await expectNoAccount(request, unknownId);
			const user = await scimUser(
				await request('POST', '/Users', { body: profile({ userName: 'user@example.test' }) }),
				201,
			);

			const path = `/Users/${user.id}`;

			const [account] = await admin.unsafe<{ id: number }[]>('SELECT id FROM users');

			if (!account) {
				throw new Error('Expected the provisioned account.');
			}

			await admin.unsafe("INSERT INTO sessions (id, user_id) VALUES ('session-before',$1)", [
				account.id,
			]);
			await admin.unsafe(
				"INSERT INTO api_tokens (id, user_id, name, token_hash) VALUES (1,$1,'n','token-before')",
				[account.id],
			);
			await admin.unsafe(
				"INSERT INTO auth_one_time_tokens (purpose, user_id, token_hash) VALUES ('reset',$1,'link-before')",
				[account.id],
			);
			await admin.unsafe(
				`ALTER TABLE auth_scim_profiles ADD CONSTRAINT fixture_display_name CHECK (display_name <> 'blocked')`,
			);
			await scimError(
				await request('PATCH', path, {
					body: patch({ op: 'replace', value: { active: false, displayName: 'blocked' } }),
				}),
				500,
				'Provisioning failed.',
			);
			expect(await scimJson(await request('GET', path), 200)).toEqual(user);
			expect([...(await admin.unsafe('SELECT id FROM sessions'))]).toEqual([
				{ id: 'session-before' },
			]);
			expect([...(await admin.unsafe('SELECT id FROM api_tokens'))]).toEqual([{ id: 1 }]);
			expect([
				...(await admin.unsafe('SELECT auth_version, session_valid_after FROM users')),
			]).toEqual([{ auth_version: 0, session_valid_after: null }]);

			const updated = await scimJson(
				await request('PATCH', path, {
					body: patch({ op: 'replace', path: 'emails.value', value: 'new@example.test' }),
				}),
				200,
			);

			expect(updated.emails).toEqual([{ value: 'new@example.test', primary: true }]);
			const [changed] = await admin.unsafe<{ email: string; auth_version: number }[]>(
				'SELECT email, auth_version FROM users',
			);

			expect([reveal(changed?.email), changed?.auth_version]).toEqual(['new@example.test', 1]);
			expect([...(await admin.unsafe('SELECT id FROM sessions'))]).toEqual([]);
			expect([...(await admin.unsafe('SELECT id FROM api_tokens'))]).toEqual([]);
			expect([...(await admin.unsafe('SELECT id FROM auth_one_time_tokens'))]).toEqual([]);
			// A deletion is reported once it has committed: one whose commit fails is not.
			await admin.unsafe(`CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql
				AS $$ BEGIN RAISE EXCEPTION 'The commit is refused.'; END $$`);
			await admin.unsafe(`CREATE CONSTRAINT TRIGGER refuse_commit AFTER UPDATE ON auth_scim_profiles
				DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit()`);
			await scimError(await request('DELETE', path), 500, 'Provisioning failed.');
			await admin.unsafe('DROP FUNCTION refuse_commit() CASCADE');
			expect((await request('GET', path)).status).toBe(200);
			expect(events).toEqual([
				event('provisioning'),
				event('provisioning', 'unavailable'),
				event('account-email-change'),
				event('provisioning', 'unavailable'),
			]);
		}));
});
