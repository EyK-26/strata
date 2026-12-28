import { afterEach, expect, spyOn, test } from 'bun:test';

import { composeApplication } from '../../../src/bootstrap/application/compose';
import { defineAuth } from '../../../src/bootstrap/auth/accounts';
import type { AuthDefinition } from '../../../src/bootstrap/auth/definedAccounts';
import { ACCOUNT_PAGES_ROOT } from '../../helpers/accountPagesRoot';
import { User } from '../../helpers/definedUser';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

const model = class {} as never;

const refused = (selection: object) => () => defineAuth(selection as never);

function application(auth: object, frontend: 'react' | 'api' = 'react') {
	return composeApplication(
		{
			name: 'test',
			...(frontend === 'react' ? { frontend } : {}),
			auth: auth as AuthDefinition,
		},
		{ root: ACCOUNT_PAGES_ROOT },
	);
}

let resolver: ReturnType<typeof spyOn> | undefined;

afterEach(() => resolver?.mockRestore());

const environment = {
	APP_ENV: 'test',
	DATABASE_URL: 'postgresql://runtime:secret@127.0.0.1:1/x',
	SESSION_SECRET: 's'.repeat(48),
	KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	SAML_IDP_SSO_URL: 'https://idp.example.test/sso',
	SAML_IDP_CERT: 'certificate',
	SAML_SP_ENTITY_ID: 'https://app.example.test/saml',
	SAML_ACS_URL: 'http://localhost:3000/auth/saml/acs',
	SAML_IDP_ISSUER: 'https://idp.example.test',
};

test('the session guard is the default and capabilities keep their defaults', () => {
	expect(defineAuth({ model: User })).toMatchObject({
		guards: ['session'],
		cookie: true,
		token: false,
	});
});

test.each([
	[{ registraton: true }, 'unknown key "registraton". Allowed keys: "guards"'],
	[{ passKey: true }, 'unknown key "passKey"'],
	[{ somethingElse: true }, 'unknown key "somethingElse". Allowed keys: "guards", "model"'],
	[{ scim: 'true' }, '"scim" must be true, false or a function of the environment.'],
	[{ passkeys: 1 }, '"passkeys" must be true or false.'],
	[{ mfa: () => true }, '"mfa" must be true or false.'],
	[{ model: 'User' }, '"model" must be your users model class'],
	[{ guards: ['cookie'] }, '"guards" must list distinct values among "api", "session".'],
	[{ guards: 'session' }, '"guards" must list distinct values'],
])('%o is refused at definition time', (selection, message) => {
	expect(refused(selection)).toThrow(message);
});

test('defineAuth refuses a selection its guards or account model cannot serve', () => {
	expect(refused({ passkeys: true, mfa: false })).toThrow('"passkeys" needs "mfa"');
	expect(refused({ guards: ['api'], oidc: true })).toThrow('need the "session" guard');
	expect(refused({ guards: [], model })).toThrow('a users "model" and a guard');
});

test('composeApplication refuses a configuration without a users model', () => {
	expect(() => application(defineAuth({ guards: ['session'] }))).toThrow(
		'accounts need a users "model"',
	);
});

test('browser sign-in providers need the page frontend', () => {
	const auth = defineAuth({ model: User, github: true, saml: () => false });

	expect(() => application(auth, 'api')).toThrow(
		'"github", "saml" sign-in runs in the browser and needs a page frontend',
	);
});

test('a switch is decided from the environment each boot receives', async () => {
	const app = application(
		defineAuth({ model: User, scim: (env) => env.PROVISIONING === 'on' }),
		'api',
	);

	const off = await app.inspectRoutes(environment);

	const on = await app.inspectRoutes({ ...environment, PROVISIONING: 'on' });

	const paths = (result: typeof on) => result.inventory.map((route) => route.path);

	expect(paths(off)).not.toContain('/scim/v2/Users');
	expect(paths(on)).toContain('/scim/v2/Users');
	expect(() => app.checkEnvironment(environment)).not.toThrow();
	expect(() => app.checkEnvironment({ ...environment, PROVISIONING: 'on' })).toThrow(
		'scim: set SCIM_WORKSPACE_TOKENS or SCIM_BEARER_TOKEN',
	);
});

test('a switch must answer true or false', () => {
	const app = application(defineAuth({ model: User, registration: (() => 'yes') as never }), 'api');

	expect(() => app.checkEnvironment(environment)).toThrow(
		'"registration" returned something other than true or false.',
	);
});

test.each([
	['passkeys', '@simplewebauthn/server'],
	['saml', '@node-saml/node-saml'],
])('%s without its package stops HTTP boots and the check', async (capability, name) => {
	const app = application(defineAuth({ model: User, [capability]: true }));

	expect(() => app.checkEnvironment(environment)).not.toThrow();

	const resolve = Bun.resolveSync;

	resolver = spyOn(Bun, 'resolveSync').mockImplementation((specifier: string, from: string) => {
		if (specifier === name) {
			throw new Error('Cannot find package');
		}

		return resolve(specifier, from);
	});

	const message = [
		'Capabilities selected in the auth configuration need packages that are not installed:',
		`  - ${capability}: run bun add ${name}`,
	].join('\n');

	expect(() => app.checkEnvironment(environment)).toThrow(message);
	await expect(app.boot({ mode: 'http', environment })).rejects.toThrow(message);
	// A command boot serves no request, so it runs without the package.
	await app.inspectRoutes(environment);
});
