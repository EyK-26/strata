import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import {
	parseLoginCredentials,
	parseTokenCredentials,
} from '@getstrata/bootstrap/auth/accountWorkflows';
import { createAccountServices, defineAccountDirectory } from '@getstrata/bootstrap/auth/accounts';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { defineModel, field } from '@getstrata/core/database/model';
import {
	createCsrfTokenCookie,
	csrfTokenOptionsFromEnvironment,
} from '@getstrata/core/http/csrfToken';
import { createApplication } from '@getstrata/core/runtime/application';
import { AuthEvents } from '@getstrata/core/security/securityEvents';
import { enableTenantRlsSql, ensurePostgresAppRole } from '@getstrata/core/tenant/enableTenantRls';
import { SQL } from 'bun';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import {
	ApiToken,
	AuthOneTimeToken,
	createAccountFlowSchema,
	User,
} from '../helpers/accountFlowFixture';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { createIsolatedPostgres, type IsolatedPostgres } from '../helpers/isolatedPostgres';
import { createPostgresWireCounter } from '../helpers/postgresWireCounter';
import { createMockDependencies } from '../unit/testHelpers';

// What one request sends to PostgreSQL under row-level security. A change in either direction
// is recorded here in the commit that causes it.

const secret = 'database-traffic-integration-secret-0123456789';

const password = 'Traffic!Password123';

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), tenant_id: field.number(), title: field.string() },
}) {
	static $fillable = ['tenant_id', 'title'] as const;
	static $timestamps = false;
}

const role = `qtraffic_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

const services = createAccountServices(
	{
		environment: {
			APP_ENV: 'test',
			APP_URL: 'http://app.test',
			TOKEN_HASH_PEPPER: secret,
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		},
		production: false,
		allowDevHeaders: false,
		jwtSecret: secret,
		sessionSecret: secret,
		signatureSecret: secret,
		readSession: () => null,
		abilities: { admin: ['*'], member: ['read'] },
		roleAbilities: () => ['read'],
		authEvents: new AuthEvents({ info() {}, warn() {} }),
		credentialAdmission: async () => undefined,
		mail: { send: async () => {} },
		runInTenant: async () => {},
		dispatchPasswordReset() {},
	},
	{
		users: true,
		cookie: true,
		token: true,
		jwt: false,
		signedUrls: true,
		guards: ['session', 'api'],
		tenantTable: true,
		serverViews: false,
		workspaceGrants: { owner: [], admin: [], member: [] },
	},
	defineAccountDirectory({
		model: User,
		tokenModel: ApiToken,
		oneTimeTokenModel: AuthOneTimeToken,
		rls: true,
		emailLookup: true,
		mfa: true,
		tenantColumn: true,
	}),
);

let isolated: IsolatedPostgres;

let admin: SQL;

let counter: ReturnType<typeof createPostgresWireCounter>;

let app: ReturnType<typeof createApplication>;

let kernel: ReturnType<typeof createHttpKernel>;

let handle: (request: Request) => Response | Promise<Response>;

let cookie = '';

let token = '';

beforeAll(async () => {
	isolated = await createIsolatedPostgres('database_traffic');
	admin = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });
	await createAccountFlowSchema(admin);
	await admin.unsafe(
		'CREATE TABLE notes (id serial PRIMARY KEY, tenant_id integer NOT NULL, title text NOT NULL)',
	);
	await admin.unsafe(enableTenantRlsSql('notes'));
	const rolePassword = crypto.randomUUID();

	await ensurePostgresAppRole(admin, {
		database: isolated.name,
		role,
		password: rolePassword,
	});

	const runtime = new URL(isolated.url);

	runtime.username = role;
	runtime.password = rolePassword;
	counter = createPostgresWireCounter(runtime.href);
	app = createApplication({
		providers: [],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: { url: counter.url, max: 1 } },
			models: [User, ApiToken, AuthOneTimeToken, Note],
		}),
	});
	await app.start();
	const invoke = createPersistenceInvocation(app, 'main');

	kernel = createHttpKernel(
		createMockDependencies(new ServiceContainer(), undefined, undefined, invoke, {
			tenancy: 'rls',
			metadata: services.metadata,
		}),
	);

	const email = 'traffic@example.test';

	const columns = services.accounts.emailColumns(email);

	const [user] = await admin.unsafe(
		`INSERT INTO users (name, email, email_lookup, password, is_admin, is_active, tenant_id, mfa_enabled, email_verified_at)
		VALUES ('Traffic', $1, $2, $3, false, true, 1, false, now()) RETURNING id`,
		[
			columns.email,
			columns.email_lookup,
			await Bun.password.hash(password, { algorithm: 'argon2id' }),
		],
	);

	await admin.unsafe(
		`INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES (1, $1, 'member', 'active')
		ON CONFLICT DO NOTHING`,
		[user.id],
	);
	await admin.unsafe("INSERT INTO notes (tenant_id, title) VALUES (1, 'first')");

	const credentials = { email, password };

	const request = () => new Request('http://app.test/login', { method: 'POST' });

	const signedIn = await invoke(
		{
			kind: 'command',
			tenant: { id: 1 },
			actor: { kind: 'system', policy: 'fixture.database-traffic' },
		},
		async (ports) => {
			const scoped = {
				...ports,
				established: {
					auth: { user: null, credentialSource: null },
					tenant: { id: 1, slug: 'one' },
					memberships: [],
				},
			};

			return {
				session: await services.workflows.signIn(
					scoped,
					request(),
					parseLoginCredentials(credentials),
				),
				token: await services.workflows.issueToken(
					scoped,
					request(),
					parseTokenCredentials({ ...credentials, tokenName: 'traffic' }),
				),
			};
		},
	);

	if (signedIn.session.status !== 'signed-in' || signedIn.token.status !== 'issued') {
		throw new Error(`Sign-in failed: ${signedIn.session.status}, ${signedIn.token.status}.`);
	}

	cookie = [signedIn.session.setCookie].flat()[0]?.split(';')[0] ?? '';
	token = signedIn.token.token;
	await admin.unsafe('UPDATE api_tokens SET tenant_id = 1');

	const read = kernel.route(
		async () =>
			Response.json({ title: (await Note.query().where({ id: 1 }).first())?.get('title') }),
		{ auth: 'required', token: 'identity' },
	);

	const write = kernel.route(
		async (incoming) => {
			const { title } = (await incoming.json()) as { title: string };

			const note = await Note.create({ tenant_id: 1, title });

			return Response.json({ title: note.get('title') }, { status: 201 });
		},
		{ auth: 'required', token: 'identity' },
	);

	handle = (incoming) => (incoming.method === 'POST' ? write(incoming) : read(incoming));
}, 60_000);

afterAll(async () => {
	kernel?.dispose();
	await app?.stop();
	counter?.stop();
	await isolated?.drop();

	if (admin) {
		const control = new SQL({ url: process.env.MIGRATION_DATABASE_URL, max: 1 });

		await control.unsafe(`DROP ROLE IF EXISTS ${role}`);
		await control.close();
		await admin.close();
	}
});

/** BEGIN and the scope's `set_config` share a round trip; the query and COMMIT do not. */
const transaction = (...queries: string[]) => ['BEGIN', 'SELECT', ...queries, 'COMMIT'];

const session = transaction('WITH');

const bearer = transaction('SELECT');

/** The user, the tenant (autocommit) and the memberships. */
const identity = [...transaction('SELECT'), 'SELECT', ...transaction('SELECT')];

const workloads = [
	{
		name: 'W1 signed-in session read',
		statements: [...session, ...identity, ...transaction('SELECT')],
		roundTrips: 13,
		status: 200,
		body: { title: 'first' },
		request: () => new Request('http://app.test/notes', { headers: { cookie } }),
	},
	{
		name: 'W2 API token read',
		statements: [...bearer, ...identity, ...transaction('SELECT')],
		roundTrips: 13,
		status: 200,
		body: { title: 'first' },
		request: () =>
			new Request('http://app.test/notes', { headers: { authorization: `Bearer ${token}` } }),
	},
	{
		name: 'W3 signed-in write',
		statements: [...session, ...identity, ...transaction('INSERT')],
		roundTrips: 13,
		status: 201,
		body: { title: 'written' },
		request: () => {
			const csrf = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

			return new Request('http://app.test/notes', {
				method: 'POST',
				headers: {
					cookie: `${cookie}; ${csrf.cookie.split(';')[0]}`,
					'x-csrf-token': csrf.token,
					origin: 'http://app.test',
					'content-type': 'application/json',
				},
				body: JSON.stringify({ title: 'written' }),
			});
		},
	},
];

describe('database traffic of one request', () => {
	for (const workload of workloads) {
		test(
			workload.name,
			async () => {
				const send = async () => {
					const response = await handle(workload.request());

					return { status: response.status, body: await response.json() };
				};

				// The first request prepares statements, which costs round trips of its own.
				await send();
				await send();
				const exchange = await counter.record(send);

				expect(exchange.result).toEqual({ status: workload.status, body: workload.body });
				expect({
					statements: exchange.statements.map((sql) => sql.split(/\s+/)[0]?.toUpperCase()),
					roundTrips: exchange.roundTrips,
				}).toEqual({ statements: workload.statements, roundTrips: workload.roundTrips });
			},
			60_000,
		);
	}
});
