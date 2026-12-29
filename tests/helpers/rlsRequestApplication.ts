import { afterAll, beforeAll } from 'bun:test';

import { SQL } from 'bun';

import { ApiToken, AuthOneTimeToken } from '#bootstrap/auth/accountModels';
import { parseLoginCredentials, parseTokenCredentials } from '#bootstrap/auth/accountRequests';
import {
	type AccountServicesOptions,
	createAccountServices,
	defineAccountDirectory,
} from '#bootstrap/auth/accounts';
import type { MetadataFactory } from '#bootstrap/persistenceContracts';
import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import { createDatabaseBindings } from '#core/database/bindings';
import { defineModel, field } from '#core/database/modelAuthoring';
import { createApplication } from '#core/runtime/application';
import { AuthEvents } from '#core/security/securityEvents';
import { enableWorkspaceRlsSql } from '#core/workspace/enableWorkspaceRls';

import { createHttpKernel, type HttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { CORE_HTTP_THROTTLE_STORE_TOKEN } from '../../src/core/contracts/serviceTokens';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createMockDependencies } from '../unit/testHelpers';

import { createAccountFlowSchema, User } from './accountFlowFixture';
import { encryptionKeyring } from './encryptionKeyring';
import { enterTransport } from './enterTransport';
import type { HttpOptionChanges } from './httpOptions';
import { createIsolatedPostgres, type IsolatedPostgres } from './isolatedPostgres';
import { ensurePostgresAppRole } from './postgresAppRole';
import { createPostgresWireCounter } from './postgresWireCounter';
import { sharedThrottles } from './sharedThrottles';

const secret = 'rls-request-application-secret-0123456789';

const password = 'Traffic!Password123';

export class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), workspace_id: field.number(), title: field.string() },
}) {
	static $fillable = ['workspace_id', 'title'] as const;
	static $timestamps = false;
}

interface Settings {
	/** Defaults to the session and API token guards. No token is issued without the latter. */
	readonly guards?: readonly ('api' | 'session')[];
	readonly environment?: Readonly<Record<string, string>>;
	readonly services?: Partial<AccountServicesOptions>;
	readonly http?: HttpOptionChanges;
	/** Seconds a request waits for the one connection. */
	readonly poolTimeout?: number;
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
			sessionSecret: secret,
			signatureSecret: secret,
			abilities: { admin: ['*'], member: ['read'] },
			roleAbilities: () => ['read'],
			authEvents: new AuthEvents({ info() {}, warn() {} }),
			credentialAdmission: async () => undefined,
			mail: { send: async () => {} },
			runInWorkspace: async () => {},
			dispatchAccountMail: Object.assign(() => {}, { send() {} }),
			...settings.services,
		},
		{
			cookie: true,
			token: settings.guards?.includes('api') ?? true,
			guards: settings.guards ?? ['session', 'api'],
			workspaces: true,
			serverViews: false,
			workspaceGrants: { owner: [], admin: [], member: [] },
		},
		defineAccountDirectory({
			model: User,
			workspaces: true,
			mfa: true,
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
		/** A kernel over the application for routes of the test's own. */
		kernel: (container?: ServiceContainer, metadata?: MetadataFactory) => HttpKernel;
		/** The same routes over lookups of the test's own. */
		serve: (metadata: MetadataFactory) => (request: Request) => Promise<Response>;
	};

	beforeAll(async () => {
		const services = accountServices(settings);

		isolated = await createIsolatedPostgres('rls_request');
		const admin = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });

		await createAccountFlowSchema(admin);
		await admin.unsafe(
			'CREATE TABLE notes (id serial PRIMARY KEY, workspace_id integer NOT NULL, title text NOT NULL)',
		);
		await admin.unsafe(enableWorkspaceRlsSql('notes'));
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
				main: { url: counter.url, max: 1, poolTimeout: settings.poolTimeout },
				models: [User, ApiToken, AuthOneTimeToken, Note],
			}),
		});
		await app.start();
		const invoke = createPersistenceInvocation(app);

		Object.assign(fixture, { admin, counter, services, invoke });
		const columns = services.accounts.emailColumns(fixture.email);

		const [user] = await admin.unsafe(
			`INSERT INTO users (name, email, email_lookup, password, is_admin, is_active, mfa_enabled, email_verified_at)
			VALUES ('Traffic', $1, $2, $3, false, true, false, now()) RETURNING id`,
			[
				columns.email,
				columns.email_lookup,
				await Bun.password.hash(password, { algorithm: 'argon2id' }),
			],
		);

		fixture.userId = user.id;
		await admin.unsafe(
			`INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES (1, $1, 'member', 'active')
			ON CONFLICT DO NOTHING`,
			[user.id],
		);
		await admin.unsafe("INSERT INTO notes (workspace_id, title) VALUES (1, 'first')");

		const credentials = { email: fixture.email, password };

		const apiGuard = settings.guards?.includes('api') ?? true;

		const request = () => new Request('http://app.test/login', { method: 'POST' });

		const signedIn = await invoke(
			{
				kind: 'command',
				workspace: { id: 1 },
				actor: { kind: 'system', policy: 'fixture.rls-request' },
			},
			async (ports) => {
				const scoped = {
					...ports,
					established: {
						auth: { user: null, credentialSource: null },
						workspace: { id: 1, slug: 'one' },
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
		await admin.unsafe('UPDATE api_tokens SET workspace_id = 1');

		fixture.kernel = (container = new ServiceContainer(), metadata = services.metadata) => {
			// The kernels of this application serve every test of the file.
			if (!container.has(CORE_HTTP_THROTTLE_STORE_TOKEN)) {
				container.set(CORE_HTTP_THROTTLE_STORE_TOKEN, sharedThrottles());
			}

			return createHttpKernel(
				createMockDependencies(container, undefined, undefined, invoke, {
					workspaces: true,
					metadata,
					...settings.http,
				}),
			);
		};
		fixture.serve = (metadata) => {
			const kernel = fixture.kernel(undefined, metadata);

			const read = enterTransport(
				kernel.route(
					async () =>
						Response.json({ title: (await Note.query().where({ id: 1 }).first())?.get('title') }),
					{ auth: 'required', token: 'identity' },
				),
			);

			const write = enterTransport(
				kernel.route(
					async (incoming) => {
						const { title } = (await incoming.json()) as { title: string };

						const note = await Note.create({ workspace_id: 1, title });

						return Response.json({ title: note.get('title') }, { status: 201 });
					},
					{ auth: 'required', token: 'identity' },
				),
			);

			return async (incoming: Request) =>
				incoming.method === 'POST' ? write(incoming) : read(incoming);
		};
		fixture.handle = fixture.serve(services.metadata);
	});

	afterAll(async () => {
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
