import { beforeEach, describe, expect, mock, test } from 'bun:test';

const state = {
	account: true,
	register: true,
	rename: true,
	remove: true,
	authenticate: true,
};

const keys = {
	devices: async () => [],
	begin: async (purpose: string) => ({ purpose }),
	register: async () => state.register,
	rename: async () => state.rename,
	remove: async () => state.remove,
	authenticate: async () => state.authenticate,
};

/** The workspace each account's credentials and challenges were scoped to. */
const workspaces: unknown[] = [];

mock.module('../../../src/bootstrap/auth/passkeys', () => ({
	passkeyAccount: async (...args: unknown[]) => {
		workspaces.push(args[4]);

		return state.account ? keys : null;
	},
}));
mock.module('@simplewebauthn/server', () => ({
	generateAuthenticationOptions: async () => ({ challenge: 'decoy' }),
}));

const { passkeyRoutes, passkeyScriptRoutes, PASSKEY_SCRIPT_PATH } =
	await import('../../../src/bootstrap/auth/passkeyRoutes');

const ORIGIN = 'https://app.example.test';

type Handler = (request: Request, ports: unknown) => Promise<Response>;

const kernel = {
	route: (handler: Handler) => handler,
	document: (handler: () => Response) => handler,
} as never;

const record = {
	id: 7,
	email: 'user@example.test',
	password: 'hash' as string | null,
	is_active: true,
	email_verified_at: new Date(),
	auth_version: 1,
};

/** What each collaborator answers in the case under test. */
let world: {
	user: { id: number; authVersion: number; tokenId?: number } | null;
	source: string;
	record: (typeof record & object) | null;
	candidate: typeof record | null;
	refused: Response | undefined;
	fresh: boolean;
	passwordRecord: typeof record | null;
	passwordOk: boolean;
	mfaOk: boolean;
	sso: boolean;
};

beforeEach(() => {
	Object.assign(state, {
		account: true,
		register: true,
		rename: true,
		remove: true,
		authenticate: true,
	});
	world = {
		user: { id: 7, authVersion: 1, tokenId: 3 },
		source: 'session',
		record: { ...record },
		candidate: { ...record },
		refused: undefined,
		fresh: false,
		passwordRecord: { ...record },
		passwordOk: true,
		mfaOk: true,
		sso: false,
	};
});

const services = {
	config: {
		appUrl: ORIGIN,
		enterpriseSsoRequired: () => world.sso,
	},
	credentialAdmission: async () => world.refused,
	accounts: {
		directory: () => ({
			findByIdOrThrow: async () => world.candidate,
			findByEmail: async () => world.candidate,
		}),
	},
	workflows: {
		withAccount: async (ports: unknown, _id: number, run: Handler) =>
			run(world.record as never, ports),
		withPasswordAccount: async (
			ports: unknown,
			_email: string,
			_password: string,
			run: (...args: unknown[]) => Promise<Response>,
		) => run(world.passwordRecord, ports, {}),
		authenticatePassword: async () => ({ ok: world.passwordOk }),
		hasFreshConfirmation: () => world.fresh,
		checkSecondFactor: () => ({ ok: world.mfaOk }),
		persistSecondFactor: async () => {},
		startSession: async () => 'session=1',
		recordSuccess: () => {},
		rotateBrowserCsrf: (response: Response) => response,
		createApiToken: async () => ({ token: 'issued', expiresAt: new Date(0) }),
	},
} as never;

const ports = {
	database: {},
	established: { tenant: { id: 1 } },
	auth: { resolveWithSource: async () => ({ user: world.user, credentialSource: world.source }) },
};

function routes(cookie = true, rls = false, token = true) {
	const table = passkeyRoutes(kernel, services, { cookie, token, rls } as never) as never as {
		'/api/v1/auth/passkeys': { GET: Handler; POST: Handler };
		'/api/v1/auth/passkeys/login': { POST: Handler };
	};

	return {
		list: table['/api/v1/auth/passkeys'].GET,
		manage: table['/api/v1/auth/passkeys'].POST,
		signIn: table['/api/v1/auth/passkeys/login'].POST,
	};
}

function post(body: unknown, headers: Record<string, string> = {}) {
	return new Request(`${ORIGIN}/passkeys`, {
		method: 'POST',
		headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
}

async function status(response: Promise<Response>) {
	return (await response).status;
}

const get = () => new Request(`${ORIGIN}/passkeys`);

describe('listing and managing devices', () => {
	test('lists for the signed-in account and denies anyone else', async () => {
		expect(await status(routes(true, true).list(get(), ports))).toBe(200);
		world.record = null;
		expect(await status(routes().list(get(), ports))).toBe(422);
		world.source = 'bearer';
		expect(await status(routes().list(get(), ports))).toBe(422);
		expect(await status(routes(false).list(get(), ports))).toBe(422);
		world.user = null;
		expect(await status(routes().list(get(), ports))).toBe(422);
		expect(await status(routes().manage(post({ action: 'options' }), ports))).toBe(422);
	});

	test('an inactive record holds no passkeys, verified or not', async () => {
		world.record = { ...record, is_active: false };
		expect(await status(routes().list(get(), ports))).toBe(422);
		world.record = Object.assign({ ...record, is_active: false }, { email_verified_at: null });
		expect(await status(routes().list(get(), ports))).toBe(422);
	});

	test('the list says so where the address is not verified', async () => {
		world.record = Object.assign({ ...record }, { email_verified_at: null });

		const response = await routes().list(get(), ports);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ code: 'email_unverified' });
	});

	test('the request must come from the application with a well formed JSON body', async () => {
		const { manage } = routes();

		for (const request of [
			post({ action: 'options' }, { origin: 'https://other.example.test' }),
			post({ action: 'options' }, { 'content-type': 'text/plain' }),
			post('{'),
			post('7'),
			post({ mfa_code: 1 }),
			post({ id: 'not an id' }),
			post({ assertion: 'text' }),
		]) {
			expect(await status(manage(request, ports))).toBe(422);
		}
	});

	test('registration options need the account to hold passkeys', async () => {
		expect(await status(routes().manage(post({ action: 'options' }), ports))).toBe(200);
		state.account = false;
		expect(await status(routes().manage(post({ action: 'options' }), ports))).toBe(422);
	});

	test('a mutation needs a password, and each action reports its own refusal', async () => {
		const run = (body: object) => status(routes().manage(post(body), ports));

		const withPassword = (body: object) => run({ password: 'secret', ...body });

		expect(await withPassword({ action: 'register', name: 'Key', registration: {} })).toBe(200);
		expect(await withPassword({ action: 'rename', name: 'Key', id: 'abc' })).toBe(200);
		expect(await withPassword({ action: 'remove', id: 'abc' })).toBe(200);
		expect(await withPassword({ action: 'register', name: ' ', registration: {} })).toBe(422);
		expect(await withPassword({ action: 'unknown', name: 'Key' })).toBe(422);
		expect(await run({ action: 'remove', id: 'abc' })).toBe(422);
		Object.assign(state, { register: false, rename: false, remove: false });
		expect(await withPassword({ action: 'register', name: 'Key', registration: {} })).toBe(422);
		expect(await withPassword({ action: 'rename', name: 'Key', id: 'abc' })).toBe(422);
		expect(await withPassword({ action: 'remove', id: 'abc' })).toBe(422);
		state.account = false;
		expect(await withPassword({ action: 'remove', id: 'abc' })).toBe(422);
	});

	test('admission, a changed account and a wrong password are refused', async () => {
		const attempt = () =>
			status(routes().manage(post({ action: 'remove', id: 'abc', password: 'x' }), ports));

		world.passwordOk = false;
		expect(await attempt()).toBe(422);
		world.passwordRecord = null;
		expect(await attempt()).toBe(422);
		world.refused = new Response(null, { status: 429 });
		expect(await attempt()).toBe(429);
		world.candidate = { ...record, email: '' };
		expect(await attempt()).toBe(422);
	});

	test('a passwordless session proves itself with a fresh confirmation', async () => {
		const passwordless = { ...record, password: null };

		world.candidate = passwordless;
		world.record = passwordless;
		world.fresh = true;
		const attempt = () => status(routes().manage(post({ action: 'remove', id: 'abc' }), ports));

		expect(await attempt()).toBe(200);
		world.record = { ...record };
		expect(await attempt()).toBe(422);
	});
});

describe('signing in', () => {
	const email = 'user@example.test';

	const signIn = (body: object, cookie = true) => status(routes(cookie).signIn(post(body), ports));

	test('refuses enterprise tenants, bad addresses and modes it does not serve', async () => {
		expect(await signIn({ mode: 'session' })).toBe(422);
		expect(await signIn({ email: 'not-an-address', mode: 'session' })).toBe(422);
		expect(await signIn({ email, mode: 'other' })).toBe(422);
		expect(await signIn({ email, mode: 'session' }, false)).toBe(422);
		world.refused = new Response(null, { status: 429 });
		expect(await signIn({ email, mode: 'session' })).toBe(429);
		world.sso = true;
		expect(await signIn({ email, mode: 'session' })).toBe(422);
	});

	test('an unknown or ineligible account looks like a known one until it asserts', async () => {
		world.candidate = null;
		expect(await signIn({ email, mode: 'session' })).toBe(200);
		expect(await signIn({ email, mode: 'session', assertion: {} })).toBe(422);
		world.candidate = { ...record };
		world.record = null;
		expect(await signIn({ email, mode: 'session' })).toBe(200);
		world.record = { ...record };
		state.account = false;
		expect(await signIn({ email, mode: 'session' })).toBe(200);
	});

	test('challenges, verifies both factors and issues the requested credential', async () => {
		expect(await signIn({ email, mode: 'token' })).toBe(200);
		const session = await routes().signIn(post({ email, mode: 'session', assertion: {} }), ports);

		expect(session.headers.get('set-cookie')).toBe('session=1');
		const token = await routes().signIn(post({ email, mode: 'token', assertion: {} }), ports);

		expect(await token.json()).toEqual({ token: 'issued', expires_at: new Date(0).toISOString() });
		world.mfaOk = false;
		expect(await signIn({ email, mode: 'token', assertion: {} })).toBe(422);
		state.authenticate = false;
		expect(await signIn({ email, mode: 'token', assertion: {} })).toBe(422);
	});
});

test('an application without API tokens issues none for a passkey', async () => {
	const { signIn } = routes(true, false, false);

	const body = { email: 'user@example.test', mode: 'token', assertion: {} };

	expect(await status(signIn(post(body), ports))).toBe(422);
	expect(await status(signIn(post({ ...body, mode: 'session' }), ports))).toBe(200);
});

test('under RLS passkeys are scoped to the established workspace', async () => {
	const scoped = { ...ports, established: { tenant: { id: 42 } } };

	for (const [rls, workspace] of [
		[true, '42'],
		[false, 'default'],
	] as const) {
		workspaces.length = 0;
		await routes(true, rls).list(get(), scoped);
		await routes(true, rls).signIn(post({ email: 'user@example.test', mode: 'session' }), scoped);
		expect(workspaces).toEqual([workspace, workspace]);
	}
});

test('the browser script is JavaScript that no cache keeps, not even for the Back button', () => {
	const script = passkeyScriptRoutes(kernel, ORIGIN, false) as never as Record<
		string,
		(request: Request) => Response
	>;

	const response = script[PASSKEY_SCRIPT_PATH]?.(new Request(ORIGIN));

	expect(response?.headers.get('content-type')).toContain('text/javascript');
	expect(response?.headers.get('cache-control')).toBe('private, no-store');
});

test('where hosts name workspaces, a ceremony runs on the origin of its own host', async () => {
	const signIn = async (host: string, origin: string, rls = true) =>
		(
			await routes(true, rls).signIn(
				new Request(`http://${host}/passkeys`, {
					method: 'POST',
					headers: { host, origin, 'content-type': 'application/json' },
					body: JSON.stringify({ email: 'user@example.test', mode: 'session' }),
				}),
				ports,
			)
		).status;

	// The request arrives over http, behind TLS offload.
	expect(await signIn('acme.app.example.test', 'https://acme.app.example.test')).toBe(200);
	expect(await signIn('app.example.test', ORIGIN)).toBe(200);

	for (const [host, origin] of [
		['acme.app.example.test', 'https://other.app.example.test'],
		['acme.app.example.test', ORIGIN],
		['acme.app.example.test', 'http://acme.app.example.test'],
		['custom.test', 'https://custom.test'],
		['custom.test', ORIGIN],
		['evilapp.example.test', 'https://evilapp.example.test'],
	] as const) {
		expect(await signIn(host, origin), `${origin} on ${host}`).toBe(422);
	}

	// One host: APP_URL's origin alone.
	expect(await signIn('internal:3000', ORIGIN, false)).toBe(200);
	expect(await signIn('acme.app.example.test', 'https://acme.app.example.test', false)).toBe(422);
});

test('the script is empty on a host outside the APP_URL domain', async () => {
	const script = passkeyScriptRoutes(kernel, ORIGIN, true) as never as Record<
		string,
		(request: Request) => Response
	>;

	const served = (host: string) =>
		script[PASSKEY_SCRIPT_PATH]?.(new Request(`http://${host}/`))?.text();

	expect(await served('custom.test')).toBe('');
	expect(await served('acme.app.example.test')).toContain('data-passkeys');
});
