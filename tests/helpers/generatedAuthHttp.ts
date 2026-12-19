import assert from 'node:assert/strict';

import { jsonCsrfHeaders, mergeCookies } from './jsonCsrf.ts';

export const runtimeFixtureAdminEmail = 'admin@example.test';

const memberAbilities = [
	'profile:read',
	'auth:tokens:read',
	'auth:tokens:write',
	'auth:tokens:delete',
];

function assertObject(value: unknown): asserts value is Record<string, unknown> {
	assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
}

/** Real generated routes only: fixture cookies are transported, never manufactured. */
export async function verifyGeneratedAuthHttp(
	origin: string,
	credentialAttemptLimit: number,
	publicOrigin = origin,
) {
	const credentials = { email: 'demo@example.com', password: 'StrataDemo!ChangeMe' };

	const requestHost = publicOrigin === origin ? undefined : new URL(publicOrigin).host;

	const request = (path: string, init: RequestInit = {}) =>
		fetch(`${origin}${path}`, {
			...init,
			headers: { ...init.headers, ...(requestHost ? { host: requestHost } : {}) },
			redirect: 'manual',
			signal: AbortSignal.timeout(5000),
		});

	const denied = await request('/api/v1/auth/login', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			origin: publicOrigin,
		},
		body: JSON.stringify(credentials),
	});

	assert.equal(denied.status, 403, 'Native login must require CSRF.');
	await denied.text();
	const loginPage = await request('/login');

	assert.equal(loginPage.status, 200);
	assert.equal(loginPage.headers.get('cache-control'), 'private, no-store');
	await loginPage.text();
	const csrfResponse = await request('/api/v1/auth/csrf');

	assert.equal(csrfResponse.status, 200);
	assert.equal(csrfResponse.headers.get('cache-control'), 'private, no-store');
	await csrfResponse.text();
	const csrf = await jsonCsrfHeaders(origin, '', publicOrigin);

	const wrong = await request('/api/v1/auth/login', {
		method: 'POST',
		headers: csrf.headers,
		body: JSON.stringify({ ...credentials, password: 'Wrong!Password123' }),
	});

	assert.equal(wrong.status, 422);
	assert.equal(wrong.headers.get('cache-control'), 'private, no-store');
	await wrong.text();
	async function browserSession(email: string) {
		const response = await request('/api/v1/auth/login', {
			method: 'POST',
			headers: csrf.headers,
			body: JSON.stringify({ ...credentials, email }),
		});

		assert.equal(response.status, 200);
		assert.equal(response.headers.get('cache-control'), 'private, no-store');
		assert.deepEqual(await response.json(), { ok: true });

		return mergeCookies(response, csrf.cookie);
	}

	const cookie = await browserSession(credentials.email);

	const login = await request('/api/v1/auth/tokens', {
		method: 'POST',
		headers: csrf.headers,
		body: JSON.stringify(credentials),
	});

	assert.equal(login.status, 200);
	assert.equal(login.headers.get('cache-control'), 'private, no-store');
	const body = await login.json();

	assertObject(body);
	assert.ok(typeof body.token === 'string');
	assert.ok(body.token.startsWith('strp_'));
	assert.ok(typeof body.expires_at === 'string' && Date.parse(body.expires_at) > Date.now());
	assert.ok(!login.headers.getSetCookie().some((value) => /_session=/.test(value)));

	async function me(
		headers: Record<string, string>,
		status: number,
		email = credentials.email,
		role = 'member',
	) {
		const response = await request('/api/v1/auth/me', { headers });

		assert.equal(response.status, status);
		assert.equal(
			response.headers.get('cache-control'),
			status === 200 ? 'private, no-store' : 'no-store',
		);
		const data = await response.json();

		assertObject(data);

		if (status === 200) {
			assert.equal(data.email, email);
			assert.equal(data.platformRole, 'member');
			const identityOnly = headers.authorization?.startsWith('Bearer ') === true;

			assert.deepEqual(data.abilities, identityOnly ? [] : memberAbilities);
			assert.deepEqual(data.workspace, {
				id: 1,
				slug: 'default',
				role,
				effectiveRole: identityOnly ? null : role,
			});
			assert.deepEqual(Object.keys(data).sort(), [
				'abilities',
				'email',
				'id',
				'name',
				'platformRole',
				'workspace',
			]);
		}

		return data;
	}

	await me({}, 401);
	await me({ cookie: mergeCookies(login, csrf.cookie) }, 401);
	await me({ cookie }, 200);
	await me({ authorization: `Bearer ${body.token}` }, 200);
	await me({ authorization: `Basic ${btoa(`${credentials.email}:${credentials.password}`)}` }, 200);
	// Starters no longer generate the JWT mint route.
	const minted = await request('/api/auth/token', {
		method: 'POST',
		headers: csrf.headers,
		body: JSON.stringify(credentials),
	});

	assert.equal(minted.status, 404);
	await minted.text();
	await me({ authorization: 'Bearer invalid', cookie }, 401);

	async function issue(email: string) {
		const response = await request('/api/v1/auth/tokens', {
			method: 'POST',
			headers: csrf.headers,
			body: JSON.stringify({ ...credentials, email }),
		});

		assert.equal(response.status, 200);
		const issued = await response.json();

		assertObject(issued);
		assert.ok(typeof issued.token === 'string' && issued.token.startsWith('strp_'));

		return { token: issued.token, cookie: await browserSession(email) };
	}

	const sibling = await issue(credentials.email);

	// The seed's platform flag alone grants no workspace role, even on a fresh login.
	const other = await issue(runtimeFixtureAdminEmail);

	// No successful authentication above may spend a slot in this failure budget.
	const credentialForms = ['/api/v1/auth/login', '/api/v1/auth/tokens'] as const;

	await me({ authorization: `Basic ${btoa(`${credentials.email}:Wrong!Password123`)}` }, 401);
	for (let failures = 2; failures < credentialAttemptLimit; failures++) {
		const path = credentialForms[failures % credentialForms.length] ?? credentialForms[0];

		const rejected = await request(path, {
			method: 'POST',
			headers: csrf.headers,
			body: JSON.stringify({ ...credentials, password: 'Wrong!Password123' }),
		});

		assert.equal(rejected.status, 422, `Failed credential attempt ${failures + 1} at ${path}`);
		await rejected.text();
	}

	const limited = await request('/api/v1/auth/login', {
		method: 'POST',
		headers: csrf.headers,
		body: JSON.stringify(credentials),
	});

	assert.equal(limited.status, 429, 'Credential forms must share the account and address budget.');
	assert.ok(limited.headers.has('retry-after'));
	await limited.text();
	await browserSession(runtimeFixtureAdminEmail);

	await me({ authorization: `Bearer ${sibling.token}` }, 200);
	const otherUser = await me(
		{ authorization: `Bearer ${other.token}` },
		200,
		runtimeFixtureAdminEmail,
		'member',
	);

	for (const incidentalCookie of ['', other.cookie]) {
		const browserCsrf = await jsonCsrfHeaders(origin, incidentalCookie, publicOrigin);

		const browserLogout = await request('/logout', {
			method: 'POST',
			headers: {
				...browserCsrf.headers,
				accept: 'application/json',
				authorization: `Bearer ${body.token}`,
			},
		});

		assert.equal(browserLogout.status, 403, 'Browser logout must deny API token credentials.');
		assert.deepEqual(await browserLogout.json(), {
			error: 'This route does not accept API tokens.',
		});
		await me({ authorization: `Bearer ${body.token}` }, 200);
		await me({ cookie: other.cookie }, 200, runtimeFixtureAdminEmail, 'member');
	}

	const mismatchedTenant = await request('/api/v1/auth/logout', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			authorization: `Bearer ${body.token}`,
			'x-tenant-id': '2',
		},
		body: '{}',
	});

	assert.equal(mismatchedTenant.status, 403, 'A foreign tenant cannot revoke this credential.');
	await mismatchedTenant.text();
	await me({ authorization: `Bearer ${body.token}` }, 200);

	const bearerLogout = await request('/api/v1/auth/logout', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			authorization: `Bearer ${body.token}`,
			cookie: other.cookie,
		},
		body: JSON.stringify({ token: sibling.token, user_id: otherUser.id }),
	});

	assert.equal(bearerLogout.status, 200);
	assert.deepEqual(await bearerLogout.json(), { ok: true });
	assert.equal(
		bearerLogout.headers.get('set-cookie'),
		null,
		'Bearer logout must not clear an incidental browser session.',
	);
	await me({ authorization: `Bearer ${body.token}` }, 401);
	await me({ cookie }, 200);
	await me({ cookie: other.cookie }, 200, runtimeFixtureAdminEmail, 'member');
	await me({ authorization: `Bearer ${sibling.token}` }, 200);
	await me({ authorization: `Bearer ${other.token}` }, 200, runtimeFixtureAdminEmail, 'member');

	const sessionCsrf = await jsonCsrfHeaders(origin, cookie, publicOrigin);

	const replay = await request('/api/v1/auth/logout', {
		method: 'POST',
		headers: { ...sessionCsrf.headers, authorization: `Bearer ${body.token}` },
		body: '{}',
	});

	assert.equal(
		replay.status,
		401,
		'Revoked bearer proof must not fall through to a valid session.',
	);
	await replay.text();
	await me({ cookie }, 200);
	const logout = await request('/api/v1/auth/logout', {
		method: 'POST',
		headers: sessionCsrf.headers,
		body: '{}',
	});

	assert.equal(logout.status, 200);
	assert.equal(logout.headers.get('cache-control'), 'private, no-store');
	assert.deepEqual(await logout.json(), { ok: true });
	await me({ cookie: mergeCookies(logout, sessionCsrf.cookie) }, 401);
	await me({ cookie }, 401);
	// Session logout is not account suspension: separately issued credentials retain their contract.
	await me({ authorization: `Bearer ${body.token}` }, 401);
	await me({ authorization: `Bearer ${sibling.token}` }, 200);
	await me({ cookie: sibling.cookie }, 200);
	await me({ authorization: `Bearer ${other.token}` }, 200, runtimeFixtureAdminEmail, 'member');
	const siblingCsrf = await jsonCsrfHeaders(origin, sibling.cookie, publicOrigin);

	const browserLogout = await request('/logout', {
		method: 'POST',
		headers: siblingCsrf.headers,
		body: '{}',
	});

	assert.equal(browserLogout.status, 302);
	assert.equal(browserLogout.headers.get('location'), '/');
	await browserLogout.text();
	await me({ cookie: sibling.cookie }, 401);
	await me({ authorization: `Bearer ${sibling.token}` }, 200);
	await me({ cookie: other.cookie }, 200, runtimeFixtureAdminEmail, 'member');
	for (const path of ['/auth/github', '/auth/oidc', '/auth/saml', '/auth/saml/metadata']) {
		const response = await request(path);

		assert.equal(response.status, 404, `Disabled provider route admitted ${path}`);
		await response.text();
	}
}

export async function verifyGeneratedScimHttp(origin: string, requestHost?: string) {
	const token = (tenant: number) => `q01-scim-tenant-${tenant}-directory-credential`;

	const request = (tenant: number, path: string, init: RequestInit = {}) =>
		fetch(`${origin}/scim/v2${path}`, {
			...init,
			redirect: 'manual',
			signal: AbortSignal.timeout(5000),
			headers: {
				'content-type': 'application/scim+json',
				authorization: `Bearer ${token(tenant)}`,
				'x-tenant-id': String(tenant === 1 ? 2 : 1),
				...(requestHost ? { host: requestHost } : {}),
				...init.headers,
			},
		});

	async function provision(tenant: number, name: string) {
		const userName = `${name}@example.test`;

		const response = await request(tenant, '/Users', {
			method: 'POST',
			body: JSON.stringify({
				schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
				userName,
				displayName: name,
				active: true,
			}),
		});

		const created = await response.json();

		assert.equal(response.status, 201, `SCIM provisioning returned ${JSON.stringify(created)}`);
		assertObject(created);
		assert.ok(typeof created.id === 'string');
		assert.equal(created.userName, userName);

		return created.id;
	}

	// SCIM directories list provisioned profiles. Ordinary starter accounts have no SCIM profile.
	const firstDirectory = [
		await provision(1, 'first-directory-user'),
		await provision(1, 'second-directory-user'),
	];

	const otherUser = await provision(2, 'other-tenant');

	for (let iteration = 0; iteration < 3; iteration++) {
		for (const [tenant, expected] of [
			[1, firstDirectory],
			[2, [otherUser]],
		] as const) {
			const response = await request(tenant, '/Users');

			assert.equal(response.status, 200);
			const list = await response.json();

			assertObject(list);
			assert.ok(Array.isArray(list.Resources));
			assert.deepEqual(
				list.Resources.map((row: { id: string }) => row.id).sort(),
				[...expected].sort(),
			);
			assert.equal(list.totalResults, expected.length);
		}
	}

	const foreign = await request(1, `/Users/${otherUser}`);

	assert.equal(foreign.status, 404);
	await foreign.text();
	const remove = await request(2, `/Users/${otherUser}`, { method: 'DELETE' });

	assert.equal(remove.status, 204);
	await remove.text();
	const deleted = await request(2, `/Users/${otherUser}`);

	assert.equal(deleted.status, 404);
	await deleted.text();
}
