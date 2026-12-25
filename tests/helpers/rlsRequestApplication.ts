import { afterAll, beforeAll } from 'bun:test';

import {
	parseLoginCredentials,
	parseTokenCredentials,
} from '@getstrata/bootstrap/auth/accountWorkflows';
import {
	type AccountServicesOptions,
	createAccountServices,
	defineAccountDirectory,
} from '@getstrata/bootstrap/auth/accounts';
import type {
	HttpPersistenceOptions,
	MetadataFactory,
} from '@getstrata/bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { defineModel, field } from '@getstrata/core/database/model';
import { createApplication } from '@getstrata/core/runtime/application';
import { AuthEvents } from '@getstrata/core/security/securityEvents';
import { enableTenantRlsSql, ensurePostgresAppRole } from '@getstrata/core/tenant/enableTenantRls';
import { SQL } from 'bun';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createMockDependencies } from '../unit/testHelpers';

import { ApiToken, AuthOneTimeToken, createAccountFlowSchema, User } from './accountFlowFixture';
import { encryptionKeyring } from './encryptionKeyring';
import { createIsolatedPostgres, type IsolatedPostgres } from './isolatedPostgres';
import { createPostgresWireCounter } from './postgresWireCounter';

const secret = 'rls-request-application-secret-0123456789';

const password = 'Traffic!Password123';

class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), tenant_id: field.number(), title: field.string() },
}) {
	static $fillable = ['tenant_id', 'title'] as const;
	static $timestamps = false;
}

interface Settings {
	/** Defaults to the session and API token guards. No token is issued without the latter. */
	readonly guards?: readonly ('api' | 'session')[];
	readonly environment?: Readonly<Record<string, string>>;
	readonly services?: Partial<AccountServicesOptions>;
	readonly http?: Partial<HttpPersistenceOptions>;
}

function accountServices(settings: Settings) {
	return createAccountServices(
		{
			environment: {
				APP_ENV: 'test',
				APP_URL: 'http://app.test',
				TOKEN_HASH_PEPPER: secret,
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				...settings.environment,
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
			...settings.services,
		},
		{
			users: true,
			cookie: true,
			token: settings.guards?.includes('api') ?? true,
			jwt: false,
			signedUrls: true,
			guards: settings.guards ?? ['session', 'api'],
			tenantTable: true,
			serverViews: false,
			workspaceGrants: { owner: [], admin: [], member: [] },
		},
		defineAccountDirectory({
			model: User,
			...((settings.guards?.includes('api') ?? true) ? { tokenModel: ApiToken } : {}),
			oneTimeTokenModel: AuthOneTimeToken,
			rls: true,
			emailLookup: true,
			mfa: true,
			tenantColumn: true,
		}),
	);
}

/**
 * An application under row-level security on its own database, one pooled connection behind a
 * wire counter, with a signed-in member of workspace 1 and that member's API token. Call it at
 * the top of a test file; the members are filled before the first test.
 */
export function useRlsRequestApplication(settings: Settings = {}) {
	const role = `qrequest_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;

	let isolated: IsolatedPostgres;

	let app: ReturnType<typeof createApplication>;

	const kernels: ReturnType<typeof createHttpKernel>[] = [];

	const fixture = {
		email: 'traffic@example.test',
		password,
		userId: 0,
		cookie: '',
		token: '',
	} as {
		email: string;
		password: string;
		userId: number;
		cookie: string;
		token: string;
		admin: SQL;
		counter: ReturnType<typeof createPostgresWireCounter>;
		services: ReturnType<typeof accountServices>;
		invoke: ReturnType<typeof createPersistenceInvocation>;
		handle: (request: Request) => Promise<Response>;
		/** The same routes over lookups of the test's own. */
		serve: (metadata: MetadataFactory) => (request: Request) => Promise<Response>;
	};

	beforeAll(async () => {
		const services = accountServices(settings);

		isolated = await createIsolatedPostgres('rls_request');
		const admin = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });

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
		const counter = createPostgresWireCounter(runtime.href);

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

		Object.assign(fixture, { admin, counter, services, invoke });
		const columns = services.accounts.emailColumns(fixture.email);

		const [user] = await admin.unsafe(
			`INSERT INTO users (name, email, email_lookup, password, is_admin, is_active, tenant_id, mfa_enabled, email_verified_at)
			VALUES ('Traffic', $1, $2, $3, false, true, 1, false, now()) RETURNING id`,
			[
				columns.email,
				columns.email_lookup,
				await Bun.password.hash(password, { algorithm: 'argon2id' }),
			],
		);

		fixture.userId = Number(user.id);
		await admin.unsafe(
			`INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES (1, $1, 'member', 'active')
			ON CONFLICT DO NOTHING`,
			[user.id],
		);
		await admin.unsafe("INSERT INTO notes (tenant_id, title) VALUES (1, 'first')");

		const credentials = { email: fixture.email, password };

		const apiGuard = settings.guards?.includes('api') ?? true;

		const request = () => new Request('http://app.test/login', { method: 'POST' });

		const signedIn = await invoke(
			{
				kind: 'command',
				tenant: { id: 1 },
				actor: { kind: 'system', policy: 'fixture.rls-request' },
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
					token: apiGuard
						? await services.workflows.issueToken(
								scoped,
								request(),
								parseTokenCredentials({ ...credentials, tokenName: 'traffic' }),
							)
						: undefined,
				};
			},
		);

		if (
			signedIn.session.status !== 'signed-in' ||
			(apiGuard && signedIn.token?.status !== 'issued')
		) {
			throw new Error(`Sign-in failed: ${signedIn.session.status}, ${signedIn.token?.status}.`);
		}

		fixture.cookie = [signedIn.session.setCookie].flat()[0]?.split(';')[0] ?? '';
		fixture.token = signedIn.token?.status === 'issued' ? signedIn.token.token : '';
		await admin.unsafe('UPDATE api_tokens SET tenant_id = 1');

		fixture.serve = (metadata) => {
			const kernel = createHttpKernel(
				createMockDependencies(new ServiceContainer(), undefined, undefined, invoke, {
					tenancy: 'rls',
					metadata,
					...settings.http,
				}),
			);

			kernels.push(kernel);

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

			return async (incoming: Request) =>
				incoming.method === 'POST' ? write(incoming) : read(incoming);
		};
		fixture.handle = fixture.serve(services.metadata);
	}, 60_000);

	afterAll(async () => {
		for (const kernel of kernels) {
			kernel.dispose();
		}

		await app?.stop();
		fixture.counter?.stop();
		await isolated?.drop();

		if (fixture.admin) {
			const control = new SQL({ url: process.env.MIGRATION_DATABASE_URL, max: 1 });

			await control.unsafe(`DROP ROLE IF EXISTS ${role}`);
			await control.close();
			await fixture.admin.close();
		}
	});

	return fixture;
}
