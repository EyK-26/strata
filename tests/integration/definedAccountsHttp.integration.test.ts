import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { defineModel, field } from '#core/database/modelAuthoring';
import { hasValidSignature } from '#core/http/signedUrl';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { defineApplication } from '../../src/bootstrap/application/definition';
import { ENVIRONMENT_TOKEN } from '../../src/bootstrap/applicationTokens';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { defineRoutes, get } from '../../src/bootstrap/routes';
import { createInProcessHandler } from '../../src/bootstrap/web/server';
import {
	createCsrfTokenCookie,
	csrfTokenOptionsFromEnvironment,
} from '../../src/core/http/csrfToken';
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

const SCIM_TOKEN = 'second-workspace-provisioning-token';

const password = 'Correct-Horse-Battery-9!';

test(
	'the auth configuration decides registration, verification and the SCIM workspace over HTTP',
	() =>
		withPostgresProvisioningFixture(async (fixture) => {
			// The pages and their layout report what they are given, as the browser would read it.
			const root = await pageRoot({
				...ACCOUNT_PAGE_FILES,
				'pages/auth/login.tsx':
					'export default function Page(props: object) { return <script type="application/json">{JSON.stringify(props)}</script>; }\n',
				'layout.tsx':
					'export default function Layout({ csrfToken, children }: any) { return <body data-csrf={csrfToken}>{children}</body>; }\n',
			});

			const operationsRole = fixture.ownerRole.replace(
				'strata_perm_owner_',
				'strata_accounts_ops_',
			);

			const schema = resolve(import.meta.dir, '../../src/bootstrap/auth/accountSchema.ts');

			await Bun.write(
				join(root, 'src/db/migrations/0001_account_schema.ts'),
				`import { createAccountSchemaMigration } from ${JSON.stringify(schema)};\n` +
					`export default createAccountSchemaMigration('0001_account_schema', { rls: true });\n`,
			);

			const environment = {
				APP_ENV: 'test',
				APP_URL: 'http://localhost',
				APP_DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
				DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
				MIGRATION_DATABASE_URL: fixture.connectionUrl(
					decodeURIComponent(new URL(process.env.MIGRATION_DATABASE_URL ?? '').username),
				),
				OPERATIONS_DATABASE_URL: fixture.connectionUrl(operationsRole),
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
				MAIL_DRIVER: 'log',
				OTEL_SDK_DISABLED: 'true',
				SESSION_SECRET: 'defined-accounts-session-secret-of-sufficient-length',
				SIGNED_URL_SECRET: 'defined-accounts-signing-secret-of-sufficient-length',
				TOKEN_HASH_PEPPER: 'defined-accounts-token-pepper-of-sufficient-length',
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				SCIM_TENANT_TOKENS: `2:${SCIM_TOKEN}`,
			};

			const sent: string[] = [];

			const define = (selection: Record<string, unknown>) =>
				composeApplication(
					defineApplication({
						name: 'test',
						frontend: 'react',
						tenancy: 'rls',
						mail: () => ({
							send: async (message: { body: string }) => void sent.push(message.body),
						}),
						// SCIM provisions into the second workspace, so its account signs in there.
						tenants: { publicHost: async () => (selection.registration ? 1 : 2) },
						routes: {
							web: defineRoutes({
								verified: get('/verified-only', () => new Response('admitted'), {
									auth: 'verified',
								}),
							}),
						},
						auth: defineAuth({ model: User, guards: ['session', 'api'], ...selection } as never),
					}),
					{ root },
				);

			const open = async (selection: Record<string, unknown>) => {
				const app = define(selection);

				await app.migrations.migrate(environment);

				return app.boot({
					mode: 'http',
					environment,
					migrate: false,
					server: { port: 0, native: { hostname: '127.0.0.1' } },
				});
			};

			try {
				await fixture.admin.unsafe(
					`CREATE ROLE ${quoteSqlIdentifier(operationsRole)} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`,
				);
				fixture.ownRole(operationsRole);

				for (const [selection, registration, verified] of [
					[{ scim: true, passkeys: true }, false, true],
					[{ registration: true, emailVerification: false }, true, false],
				] as const) {
					const server = await open(selection);

					const url = (path: string) => new URL(path, server.server.url);

					try {
						if (!registration) {
							await fixture.admin.unsafe(
								"INSERT INTO tenant (id, slug) VALUES (1, 'first'), (2, 'second') ON CONFLICT DO NOTHING",
							);
							await fixture.admin.unsafe(
								`GRANT USAGE ON SCHEMA public TO ${quoteSqlIdentifier(operationsRole)}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${quoteSqlIdentifier(operationsRole)}`,
							);
						}

						// A passkey is offered on APP_URL's host alone.
						const login = await fetch(url('/login'), { headers: { host: 'localhost' } });

						expect(login.status).toBe(200);
						const html = await login.text();

						const props = JSON.parse(
							(/<script type="application\/json">(.*?)<\/script>/.exec(html)?.[1] ?? '').replaceAll(
								'&quot;',
								'"',
							),
						);

						expect(props.registrationEnabled).toBe(registration);
						expect(props.passkeys).toBe(!registration);

						const cookie = login.headers
							.getSetCookie()
							.map((value) => value.split(';')[0])
							.join('; ');

						const csrf = /data-csrf="([^"]+)"/.exec(html)?.[1] ?? '';

						const browser = {
							cookie,
							host: 'localhost',
							origin: 'http://localhost',
							'x-csrf-token': csrf,
						};

						const email = `person-${registration}@example.test`;

						const api = await fetch(url('/api/v1/auth/register'), {
							method: 'POST',
							headers: {
								...browser,
								'content-type': 'application/json',
								accept: 'application/json',
							},
							body: JSON.stringify({ name: 'Person', email, password }),
						});

						const form = await fetch(url('/register'), {
							method: 'POST',
							redirect: 'manual',
							headers: browser,
							body: new URLSearchParams({
								_token: csrf,
								name: 'Person',
								email: `form-${email}`,
								password,
							}),
						});

						const shown = await fetch(url('/register'));

						if (registration) {
							expect([api.status, shown.status]).toEqual([201, 200]);
							expect(form.status).toBe(302);

							// A taken address is answered alike, and its owner is told after the response.
							const again = await fetch(url('/api/v1/auth/register'), {
								method: 'POST',
								headers: {
									...browser,
									'content-type': 'application/json',
									accept: 'application/json',
								},
								body: JSON.stringify({ name: 'Person', email, password }),
							});

							expect([again.status, await again.json()]).toEqual([201, await api.json()]);
						} else {
							expect([api.status, form.status, shown.status]).toEqual([404, 404, 404]);

							const created = await fetch(url('/scim/v2/Users'), {
								method: 'POST',
								headers: {
									authorization: `Bearer ${SCIM_TOKEN}`,
									'content-type': 'application/scim+json',
									'x-tenant-id': '1',
								},
								body: JSON.stringify({
									schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
									userName: 'provisioned@example.test',
								}),
							});

							expect(created.status).toBe(201);
							expect(
								await fixture.admin.unsafe(
									'SELECT tenant_id FROM auth_scim_profiles ORDER BY tenant_id',
								),
							).toEqual([{ tenant_id: 2 }]);
							// An account to sign in with, not yet verified.
							const hash = await Bun.password.hash(password);

							await fixture.admin.unsafe(
								`UPDATE users SET password = ${quoteSqlLiteral(hash)}, email_verified_at = NULL`,
							);
						}

						if (registration) {
							// Registration joins no workspace; the guarded route asks for a membership.
							await fixture.admin.unsafe(
								"INSERT INTO workspace_memberships (tenant_id, user_id, role, status) SELECT 1, id, 'member', 'active' FROM users ON CONFLICT DO NOTHING",
							);
						}

						const who = registration ? email : 'provisioned@example.test';

						const signedIn = await fetch(url('/api/v1/auth/login'), {
							method: 'POST',
							headers: {
								...browser,
								'content-type': 'application/json',
								accept: 'application/json',
							},
							body: JSON.stringify({ email: who, password }),
						});

						const session = signedIn.headers
							.getSetCookie()
							.map((value) => value.split(';')[0])
							.join('; ');

						const guarded = await fetch(url('/verified-only'), {
							headers: { cookie: session, accept: 'application/json' },
							redirect: 'manual',
						});

						expect(signedIn.status).toBe(200);
						expect(guarded.status).toBe(verified ? 403 : 200);

						if (verified) {
							const token = /csrf[^=;]*=([^;]+)/.exec(session)?.[1] ?? '';

							const requested = await fetch(url('/api/v1/auth/verification-notification'), {
								method: 'POST',
								headers: {
									...browser,
									cookie: session,
									'x-csrf-token': decodeURIComponent(token),
									accept: 'application/json',
								},
							});

							expect(requested.status).toBe(200);
							// The browser page takes the link the mail holds, signed for the workspace.
							const link = new URL(/https?:\/\/\S+/.exec(sent.at(-1) ?? '')?.[0] ?? '');

							// The signature alone holds the link to the workspace the mail was sent in.
							for (const [workspace, holds] of [
								[2, true],
								[1, false],
							] as const) {
								expect(hasValidSignature(link, environment.SIGNED_URL_SECRET, { workspace })).toBe(
									holds,
								);
							}

							expect(link.searchParams.has('workspace')).toBeFalse();
							const followed = await fetch(url(`${link.pathname}${link.search}`), {
								headers: { host: 'localhost', cookie: session },
								redirect: 'manual',
							});

							expect([followed.status, followed.headers.get('location')]).toEqual([302, '/']);

							const admitted = await fetch(url('/verified-only'), {
								headers: { cookie: session },
							});

							expect(admitted.status).toBe(200);

							// Under row-level security an address with no account is answered like one
							// with an account: options, and a stored challenge that nobody owns.
							for (const address of [who, 'nobody@example.test']) {
								const options = await fetch(url('/api/v1/auth/passkeys/login'), {
									method: 'POST',
									headers: { ...browser, 'content-type': 'application/json' },
									body: JSON.stringify({ email: address, mode: 'session' }),
								});

								expect([options.status, Object.keys((await options.json()) as object)]).toEqual([
									200,
									expect.arrayContaining(['challenge', 'rpId']),
								]);
							}

							expect(
								await fixture.admin.unsafe(
									'SELECT user_id IS NULL AS unowned FROM auth_passkey_challenges ORDER BY 1',
								),
							).toEqual([{ unowned: false }, { unowned: true }]);
						}
					} finally {
						// Stopping waits for the mail accepted for delivery.
						await server.application.stop();
					}

					if (registration) {
						expect(sent.filter((body) => body.includes('already has one'))).toHaveLength(1);
					}
				}

				// Required single sign-on holds on the routes of either boot, configured or not.
				const provider = {
					OIDC_ISSUER: 'https://issuer.example.test',
					OIDC_CLIENT_ID: 'client',
					OIDC_CLIENT_SECRET: 'client-secret-of-sufficient-length-for-oidc',
					OAUTH_STATE_SECRET: 'defined-accounts-state-secret-of-sufficient-length',
				};

				const sso = define({ registration: true, oidc: true });

				for (const [mode, settings] of [
					['http', provider],
					['command', provider],
					['command', {}],
				] as const) {
					const settled = { ...environment, ...settings, ENTERPRISE_SSO_REQUIRED: 'true' };

					const booted = await sso.boot({ environment: settled, mode, migrate: false });

					const dispatch = createInProcessHandler({ routes: booted.routes, environment: settled });

					try {
						const csrf = createCsrfTokenCookie(
							csrfTokenOptionsFromEnvironment(booted.context.container.resolve(ENVIRONMENT_TOKEN)),
						);

						const origin = new URL(settled.APP_URL ?? 'http://localhost:3000').origin;

						const refused = await dispatch(
							new Request(`${origin}/api/v1/auth/login`, {
								method: 'POST',
								headers: {
									origin,
									'content-type': 'application/json',
									cookie: csrf.cookie.split(';')[0] ?? '',
									'x-csrf-token': decodeURIComponent(
										csrf.cookie.split(';')[0]?.split('=')[1] ?? '',
									),
								},
								body: JSON.stringify({ email: 'person-true@example.test', password }),
							}),
						);

						expect([mode, refused.status, await refused.json()]).toEqual([
							mode,
							403,
							{ error: 'Enterprise sign-in is required.', code: 'enterprise_sign_in_required' },
						]);
					} finally {
						await dispatch.drain();
						await booted.application.stop();
					}
				}
			} finally {
				await rm(root, { force: true, recursive: true });
			}
		}),
	60_000,
);
