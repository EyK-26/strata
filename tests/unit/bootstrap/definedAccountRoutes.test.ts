import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import type { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { defineRoutes, post } from '@getstrata/bootstrap/routes';
import { CORE_ABILITY_CHECKER_TOKEN } from '@getstrata/core/contracts/serviceTokens';
import { defineModel, field } from '@getstrata/core/database/model';

import { defineApp } from '../../../src/bootstrap/application.ts';
import { scimRoutes } from '../../../src/bootstrap/auth/accountApiRoutes';
import { accountBrowserRoutes } from '../../../src/bootstrap/auth/accountBrowserRoutes';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import { PASSKEY_SCRIPT_PATH } from '../../../src/bootstrap/auth/passkeyRoutes';
import { User } from '../../helpers/definedUser';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

const environment = {
	APP_ENV: 'local',
	APP_DATABASE_URL: 'postgresql://runtime:secret@127.0.0.1:1/routes',
	SESSION_SECRET: 's'.repeat(48),
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	SAML_IDP_SSO_URL: 'https://idp.example.test/sso',
	SAML_IDP_CERT: 'certificate-text',
	SAML_SP_ENTITY_ID: 'https://app.example.test/saml',
	SAML_ACS_URL: 'http://localhost:3000/auth/saml/acs',
	SAML_IDP_ISSUER: 'https://idp.example.test',
	GITHUB_CLIENT_ID: 'id',
	GITHUB_CLIENT_SECRET: 'secret',
	OIDC_ISSUER: 'https://idp.example.test',
	OIDC_CLIENT_ID: 'id',
	OIDC_CLIENT_SECRET: 'secret',
	SCIM_BEARER_TOKEN: 'routes-scim-token',
};

async function paths(selection: Record<string, unknown>, tenancy: 'none' | 'rls') {
	const app = defineApp({
		root: tmpdir(),
		frontend: 'react',
		tenancy,
		database: (env: Readonly<Record<string, string | undefined>>) => ({
			url: env.APP_DATABASE_URL ?? '',
		}),
		ensureDatabase: async () => {},
		renderPage: () => '',
		outbox: { listeners: [] },
		auth: defineAuth({ model: User, ...selection } as never),
	} as never);

	const { inventory } = await app.inspectRoutes({
		...environment,
		...(tenancy === 'rls'
			? { OPERATIONS_DATABASE_URL: 'postgresql://operations:secret@127.0.0.1:1/routes' }
			: {}),
	});

	expect(app.accounts).toBeDefined();

	return new Set(inventory.map((route: { path: string }) => route.path));
}

test('every selected capability contributes its account routes', async () => {
	const every = await paths(
		{
			guards: ['session', 'api'],
			registration: true,
			passkeys: true,
			github: true,
			oidc: true,
			scim: true,
			saml: true,
			workspaceGrants: { owner: ['workspace:manage'], admin: [], member: [] },
		},
		'rls',
	);

	for (const path of [
		'/login',
		'/register',
		'/account/mfa',
		'/api/v1/auth/login',
		'/api/v1/auth/tokens',
		'/api/v1/auth/passkeys',
		PASSKEY_SCRIPT_PATH,
		'/auth/github',
		'/auth/oidc/callback',
		'/auth/saml/acs',
		'/api/v1/workspace/invitations',
		'/scim/v2/Users',
	]) {
		expect(every).toContain(path);
	}
});

test('a capability that is not selected adds no route', async () => {
	const minimal = await paths(
		{ guards: ['session'], mfa: false, emailVerification: false },
		'none',
	);

	expect(minimal).toContain('/login');

	for (const path of ['/account/mfa', '/auth/github', '/scim/v2/Users', '/api/v1/auth/tokens']) {
		expect(minimal).not.toContain(path);
	}
});

test('a token-only application serves the account API without browser pages', async () => {
	const api = await paths({ guards: ['api'] }, 'none');

	expect(api).toContain('/api/v1/auth/me');
	expect(api).not.toContain('/login');
});

test('SCIM and browser routes refuse to build without their services', () => {
	const kernel = {} as never;

	expect(() => scimRoutes(kernel, {} as never)).toThrow(
		'SCIM routes need the SCIM account service.',
	);
	expect(() => accountBrowserRoutes(kernel, {} as never, {} as never, {} as never)).toThrow(
		'Browser account routes need flash messages.',
	);
});

test('each sign-in provider is selected on its own', async () => {
	const github = await paths({ guards: ['session'], github: true }, 'none');

	expect(github).toContain('/auth/github');
	expect(github).not.toContain('/auth/saml');
	expect(github).not.toContain('/auth/oidc');

	const saml = await paths({ guards: ['session'], saml: true }, 'none');

	expect(saml).toContain('/auth/saml');
	expect(saml).not.toContain('/auth/github');
});

test('command boots leave a provider without settings unconnected', async () => {
	const app = defineApp({
		root: tmpdir(),
		frontend: 'react',
		renderPage: () => '',
		tenancy: 'none',
		database: (env: Readonly<Record<string, string | undefined>>) => ({
			url: env.APP_DATABASE_URL ?? '',
		}),
		ensureDatabase: async () => {},
		outbox: { listeners: [] },
		auth: defineAuth({ model: User, guards: ['session'], saml: true, oidc: true } as never),
	} as never);

	const bare = Object.fromEntries(
		Object.entries(environment).filter(([name]) => !/^(SAML|OIDC)_/.test(name)),
	);

	await app.inspectRoutes({ ...bare, ENTERPRISE_SSO_REQUIRED: 'true' });
});

test('SCIM is refused on a users model without the workspace field', () => {
	class Member extends defineModel({
		table: 'users',
		fields: { id: field.number(), email: field.string() },
	}) {}

	expect(() =>
		defineApp({
			root: tmpdir(),
			frontend: 'api',
			tenancy: 'none',
			auth: defineAuth({ model: Member, guards: ['api'], scim: true } as never),
		} as never),
	).toThrow('"scim" needs "tenant_id: field.number()"');
});

test('a route asking for an ability no role holds refuses the boot, naming where to grant it', async () => {
	const inspect = (options: {
		ability?: { ability?: string; tokenAbility?: string };
		grants?: readonly string[];
		roleAbilities?: () => string[];
		guards?: readonly string[];
	}) =>
		defineApp({
			root: tmpdir(),
			frontend: 'react',
			renderPage: () => '',
			tenancy: 'none',
			database: () => ({ url: environment.APP_DATABASE_URL }),
			ensureDatabase: async () => {},
			outbox: { listeners: [] },
			auth: defineAuth({
				model: User,
				guards: options.guards ?? ['session', 'api'],
				...(options.roleAbilities ? { roleAbilities: options.roleAbilities } : {}),
			} as never),
			discovery: {
				modules: [
					{
						name: 'products',
						...(options.grants ? { abilities: { member: options.grants } } : {}),
						routes: defineRoutes({
							archive: post(
								'/products/archive',
								async () => new Response(),
								options.ability ?? { tokenAbility: 'products:archive' },
							),
						}),
					},
				],
			},
		} as never).inspectRoutes(environment);

	const refused =
		/"products\.api\.archive" requires the ability "products:archive".*src\/modules\/products\/index\.ts/;

	await expect(inspect({})).rejects.toThrow(refused);
	await expect(inspect({ ability: { ability: 'products:archive' } })).rejects.toThrow(refused);
	await expect(inspect({ grants: ['products:archive'] })).resolves.toBeDefined();
	// Nothing to list: the application's resolver may grant it.
	await expect(inspect({ roleAbilities: () => [] })).resolves.toBeDefined();
	// An application that issues no tokens is never asked for a token ability.
	await expect(inspect({ guards: ['session'] })).resolves.toBeDefined();
});

function inspectAbility(
	options: {
		tenancy?: 'none' | 'rls';
		tokenAbility: string;
		selection?: Record<string, unknown>;
		definition?: Record<string, unknown>;
		providers?: readonly unknown[];
	} = { tokenAbility: 'products:archive' },
) {
	const { tenancy = 'none' } = options;

	return defineApp({
		root: tmpdir(),
		frontend: 'react',
		renderPage: () => '',
		tenancy,
		database: () => ({ url: environment.APP_DATABASE_URL }),
		ensureDatabase: async () => {},
		outbox: { listeners: [] },
		auth: defineAuth({ model: User, guards: ['api'], ...options.selection } as never),
		discovery: {
			modules: [
				{
					name: 'products',
					...(options.providers ? { providers: options.providers } : {}),
					routes: defineRoutes({
						archive: post('/products/archive', async () => new Response(), {
							tokenAbility: options.tokenAbility,
						}),
					}),
				},
			],
		},
		...options.definition,
	} as never).inspectRoutes({
		...environment,
		...(tenancy === 'rls'
			? { OPERATIONS_DATABASE_URL: 'postgresql://operations:secret@127.0.0.1:1/routes' }
			: {}),
	});
}

test("an application's own ability checker may grant what no list shows", async () => {
	const checker = { tokenCan: () => true, requireAbility: () => undefined };

	await expect(
		inspectAbility({
			tokenAbility: 'products:archive',
			providers: [
				{
					name: 'products.abilities',
					register({ container }: { container: ServiceContainer }) {
						container.set(CORE_ABILITY_CHECKER_TOKEN, checker);
					},
				},
			],
		}),
	).resolves.toBeDefined();
});

test('under row-level security only what a workspace request can hold counts as granted', async () => {
	const selection = { workspaceGrants: { owner: [], admin: [], member: ['billing:read'] } };

	// The platform admin holds it; no workspace request carries the platform admin's abilities.
	await expect(
		inspectAbility({ tenancy: 'rls', tokenAbility: 'audit:read', selection }),
	).rejects.toThrow('requires the ability "audit:read", which no role holds');
	// The framework's own routes declare nothing to check, with or without "workspace:manage".
	await expect(
		inspectAbility({
			tenancy: 'rls',
			tokenAbility: 'billing:read',
			selection,
			definition: { billing: true, webhooks: true },
		}),
	).resolves.toBeDefined();
});
