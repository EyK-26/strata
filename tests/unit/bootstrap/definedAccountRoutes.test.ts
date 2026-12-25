import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AppModule } from '@getstrata/bootstrap/contracts';
import { defineRoutes, post, resource } from '@getstrata/bootstrap/routes';
import { Policy } from '@getstrata/core/auth/policy';
import { defineModel, field } from '@getstrata/core/database/model';

import { applicationRoutes, composeDefinition } from '../../../src/bootstrap/application/compose';
import { scimRoutes } from '../../../src/bootstrap/auth/accountApiRoutes';
import { accountBrowserRoutes } from '../../../src/bootstrap/auth/accountBrowserRoutes';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import { PASSKEY_SCRIPT_PATH } from '../../../src/bootstrap/auth/passkeyRoutes';
import { ACCOUNT_PAGES_ROOT } from '../../helpers/accountPagesRoot';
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
	const app = composeDefinition({
		root: ACCOUNT_PAGES_ROOT,
		frontend: 'react',
		tenancy,
		database: (env: Readonly<Record<string, string | undefined>>) => ({
			url: env.APP_DATABASE_URL ?? '',
		}),
		ensureDatabase: async () => {},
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

	// Workspaces exist only under row-level security.
	expect([...minimal].filter((path) => path.includes('workspace'))).toEqual([]);
});

test('turning MFA or email verification off removes each of its routes and no other', async () => {
	const optional = {
		mfa: [
			'/account/mfa',
			'/api/v1/auth/confirm-password',
			'/api/v1/auth/mfa',
			'/api/v1/auth/mfa/management',
			'/confirm-password',
			'/login/mfa',
		],
		emailVerification: [
			'/api/v1/auth/verification-notification',
			'/api/v1/auth/verify-email',
			'/email/verification-notification',
			'/email/verify',
		],
	};

	for (const guards of [['session', 'api'], ['session'], ['api']]) {
		const every = await paths({ guards }, 'none');

		for (const [option, removed] of Object.entries(optional)) {
			const without = await paths({ guards, [option]: false }, 'none');

			expect([...every].filter((path) => !without.has(path)).sort()).toEqual(
				removed.filter((path) => guards.includes('session') || path.startsWith('/api/')),
			);
			expect([...without].filter((path) => !every.has(path))).toEqual([]);
		}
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
	const app = composeDefinition({
		root: ACCOUNT_PAGES_ROOT,
		frontend: 'react',
		tenancy: 'none',
		database: (env: Readonly<Record<string, string | undefined>>) => ({
			url: env.APP_DATABASE_URL ?? '',
		}),
		ensureDatabase: async () => {},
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
		composeDefinition({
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
		composeDefinition({
			root: ACCOUNT_PAGES_ROOT,
			frontend: 'react',
			tenancy: 'none',
			database: () => ({ url: environment.APP_DATABASE_URL }),
			ensureDatabase: async () => {},
			auth: defineAuth({
				model: User,
				guards: options.guards ?? ['session', 'api'],
				...(options.roleAbilities ? { roleAbilities: options.roleAbilities } : {}),
			} as never),
			register: {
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

test('a resource() route of the application grants members its token abilities', async () => {
	class ProductPolicy extends Policy {}

	class ProductController {
		list() {
			return new Response();
		}

		index() {
			return new Response();
		}
	}

	const boot = (api: NonNullable<AppModule['routes']>) =>
		composeDefinition({
			root: ACCOUNT_PAGES_ROOT,
			frontend: 'react',
			tenancy: 'none',
			database: () => ({ url: environment.APP_DATABASE_URL }),
			ensureDatabase: async () => {},
			auth: defineAuth({ model: User, guards: ['session', 'api'] } as never),
			routes: applicationRoutes({ api, web: defineRoutes({}) }),
			register: { policies: [ProductPolicy], modules: [] },
		} as never).inspectRoutes(environment);

	await boot(
		defineRoutes({
			products: resource('/products', ProductController, { model: User, only: ['index'] }),
		}),
	);
	await expect(
		boot(
			defineRoutes({
				archive: post('/archive', async () => new Response(), {
					tokenAbility: 'products:archive',
				}),
			}),
		),
	).rejects.toThrow('requires the ability "products:archive"');
});

test('a boot refusal never quotes the secrets of its environment', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-boot-secret-'));

	try {
		await mkdir(join(root, 'src/policies'), { recursive: true });
		await writeFile(
			join(root, 'src/policies/A.ts'),
			`throw new Error(${JSON.stringify(`bad key ${environment.SESSION_SECRET}`)});`,
		);

		const boot = composeDefinition({
			root,
			tenancy: 'none',
			database: () => ({ url: environment.APP_DATABASE_URL }),
			ensureDatabase: async () => {},
			auth: defineAuth({ model: User, guards: ['session'] } as never),
		} as never).inspectRoutes(environment);

		await expect(boot).rejects.toThrow('src/policies/A.ts: bad key [redacted]');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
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

	return composeDefinition({
		root: ACCOUNT_PAGES_ROOT,
		frontend: 'react',
		tenancy,
		database: () => ({ url: environment.APP_DATABASE_URL }),
		ensureDatabase: async () => {},
		auth: defineAuth({ model: User, guards: ['api'], ...options.selection } as never),
		register: {
			listeners: [],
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
