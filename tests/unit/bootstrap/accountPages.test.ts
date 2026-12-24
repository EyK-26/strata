import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
	rls: false,
	workspace: false,
	mfa: true,
	emailVerification: false,
	passkeys: false,
	github: false,
	oidc: false,
	saml: false,
	scim: false,
};

test('a selected capability without its page stops route construction and names each file', async () => {
	const root = await mkdtemp(join(tmpdir(), 'account-pages-'));

	try {
		await mkdir(join(root, 'resources/js/Pages/Auth'), { recursive: true });

		expect(() => buildAccountRoutes(stub, stub, features, { frontend: 'react', root })).toThrow(
			/Create resources\/js\/Pages\/Auth\/Login\.tsx, .*MfaChallenge\.tsx.*: the account/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
