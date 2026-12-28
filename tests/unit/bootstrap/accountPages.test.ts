import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { accountFormRoute } from '../../../src/bootstrap/auth/accountFormRoutes.ts';
import { buildAccountRoutes } from '../../../src/bootstrap/auth/accountRoutes.ts';

/** Stands in for every collaborator: route construction only reads and binds them. */
const stub: never = new Proxy(function stubbed() {} as never, {
	get: (_target, property) => (property === Symbol.toPrimitive ? () => 'stub' : stub),
	apply: () => stub,
});

const features = {
	cookie: true,
	token: false,
	htmlAuth: true,
	workspaces: false,
	mfa: true,
	emailVerification: false,
	passkeys: false,
	github: false,
	oidc: false,
	saml: false,
	scim: false,
};

const names = [
	'login',
	'register',
	'forgot-password',
	'reset-password',
	'account',
	'mfa-challenge',
	'mfa-setup',
	'confirm-password',
];

async function withPages(write: Record<string, string>, run: (build: () => unknown) => void) {
	const root = await mkdtemp(join(tmpdir(), 'account-pages-'));

	try {
		const directory = join(root, 'resources/js/pages/auth');

		await mkdir(directory, { recursive: true });
		for (const [name, contents] of Object.entries(write)) {
			await writeFile(join(directory, `${name}.tsx`), contents);
		}

		run(() => buildAccountRoutes(stub, stub, stub, features, { frontend: 'react', root }));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test('a selected capability without its page stops route construction and names each file', async () => {
	await withPages({}, (build) => {
		expect(build).toThrow(
			`Create ${names.map((name) => `resources/js/pages/auth/${name}.tsx`).join(', ')}: the account routes render these pages.`,
		);
	});
});

test('workspaces need the pages of their invitations and members too', async () => {
	await withPages({}, () => {
		const withWorkspaces = { ...features, workspaces: true };

		expect(() =>
			buildAccountRoutes(stub, stub, stub, withWorkspaces, { frontend: 'react', root: '/nowhere' }),
		).toThrow('resources/js/pages/auth/invitation.tsx, resources/js/pages/auth/members.tsx');
	});
});

test('an account form posts to its page with the query, which carries a reset token', () => {
	const request = new Request('http://app.test/reset-password?email=a%40b.test&token=signed');

	expect(accountFormRoute(request, 'auth.resetPassword')).toEqual([
		'POST',
		'/reset-password?email=a%40b.test&token=signed',
	]);
	// Another page's query is no part of it.
	expect(accountFormRoute(request, 'auth.logout')).toEqual(['POST', '/logout']);
	expect(accountFormRoute(request, 'projects.store')).toBeUndefined();
});
