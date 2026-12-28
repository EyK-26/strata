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

/** Who each sign-in challenge for no account was stored for, and where. */
const unowned: unknown[][] = [];

/** The workspace each account's credentials and challenges were scoped to. */
const workspaces: unknown[] = [];

mock.module('../../../src/bootstrap/auth/passkeys', () => ({
	passkeyAccount: async (...args: unknown[]) => {
		workspaces.push(args[4]);

		return state.account ? keys : null;
	},
	passkeySignInOptions: async (...args: unknown[]) => {
		unowned.push(args.slice(3));

		return { challenge: 'decoy' };
	},
}));
mock.module('@simplewebauthn/server', () => ({}));

const { passkeyRoutes, passkeyScriptRoutes, PASSKEY_SCRIPT_PATH } =
	await import('../../../src/bootstrap/auth/passkeyRoutes');

const { accountAccessOver } = await import('../../helpers/accountAccessOver');

const { createMemoryThrottleStore } = await import('#core/http/memoryThrottleMiddleware');

const { createCredentialAdmission } = await import('#core/http/throttleMiddleware');

const { runWithRequestMeta } = await import('#core/http/requestMetaContext');

const ORIGIN = 'https://app.example.test';

type Handler = (request: Request, ports: unknown) => Promise<Response>;

const kernel = {
	route: (handler: Handler) => handler,
	document: (handler: () => Response) => handler,
} as never;

const hash = await Bun.password.hash('x');

const record = {
	id: 7,
	email: 'user@example.test',
	password: hash as string | null,
	is_active: true,
	email_verified_at: new Date(),
	auth_version: 1,
	mfa_enabled: false,
};

/** What each collaborator answers in the case under test. */
let world: {
	user: { id: number; authVersion: number; tokenId?: number } | null;
	source: string;
	record: (typeof record & object) | null;
	candidate: typeof record | null;
	refused: Response | undefined;
	/** The application's own admission, for the cases that count attempts. */
	admit: ReturnType<typeof createCredentialAdmission> | undefined;
	events: string[];
	fresh: boolean;
	passwordOk: boolean;
	/** The second factor a right password is still refused for. */
	codeRefused: 'mfa_required' | 'mfa_invalid' | undefined;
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
		admit: undefined,
		events: [],
		fresh: false,
		passwordOk: true,
		codeRefused: undefined,
		mfaOk: true,
		sso: false,
	};
});

const credentialAdmission = async (
	...args: Parameters<ReturnType<typeof createCredentialAdmission>>
) => (world.admit ? world.admit(...args) : world.refused);

const events = {
	record: (action: string, outcome: string, mechanism: string) =>
		world.events.push(`${action}:${outcome}:${mechanism}`),
};

/** The real account lock, principal check and attempt counting, over the case's record. */
const access = accountAccessOver(() => world.record, { credentialAdmission, events });

const services = {
	config: {
		appUrl: ORIGIN,
		enterpriseSsoRequired: () => world.sso,
	},
	credentialAdmission,
	events,
	accounts: {
		directory: () => ({
			findByIdOrThrow: async () => world.candidate,
			findByEmail: async () => world.candidate,
		}),
	},
	workflows: {
		...access,
		authenticatePassword: async () => {
			const error = world.passwordOk ? world.codeRefused : 'invalid_credentials';

			return error ? { ok: false, error } : { ok: true };
		},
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

/** The status of a request that the handler refuses by throwing. */
async function refusedStatus(response: Promise<Response>) {
	const failure = await response.then(
		() => null,
		(error: unknown) => error,
	);

	return Reflect.get(Object(failure), 'status');
}

describe('listing and managing devices', () => {
	test('lists for the signed-in account and denies anyone else', async () => {
		expect(await status(routes(true, true).list(get(), ports))).toBe(200);
		world.record = null;
		expect(await refusedStatus(routes().list(get(), ports))).toBe(409);
		world.source = 'bearer';

		for (const response of [
			await routes().list(get(), ports),
			await routes().manage(post({ action: 'options' }), ports),
		]) {
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({ code: 'credential_not_supported' });
		}

		expect(await refusedStatus(routes(false).list(get(), ports))).toBe(409);
		world.user = null;
		expect(await status(routes().list(get(), ports))).toBe(403);
	});

	test('an inactive or changed account reaches no passkeys', async () => {
		for (const changed of [
			{ ...record, is_active: false },
			Object.assign({ ...record, is_active: false }, { email_verified_at: null }),
			{ ...record, auth_version: 2 },
		]) {
			world.record = changed;
			expect(await refusedStatus(routes().list(get(), ports))).toBe(409);
			expect(await refusedStatus(routes().manage(post({ action: 'options' }), ports))).toBe(409);
			expect(
				await refusedStatus(
					routes().manage(post({ action: 'remove', id: 'abc', password: 'x' }), ports),
				),
			).toBe(409);
		}
	});

	test('every request says so where the address is not verified', async () => {
		world.record = Object.assign({ ...record }, { email_verified_at: null });

		for (const response of [
			await routes().list(get(), ports),
			await routes().manage(post({ action: 'options' }), ports),
			await routes().manage(post({ action: 'remove', id: 'abc', password: 'secret' }), ports),
		]) {
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({ code: 'email_unverified' });
		}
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
		expect(await status(routes().list(get(), ports))).toBe(422);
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
		Object.assign(world, { passwordOk: true, codeRefused: 'mfa_required' });
		expect(await attempt()).toBe(401);
		world.codeRefused = 'mfa_invalid';
		expect(await attempt()).toBe(422);
		world.record = null;
		expect(
			await refusedStatus(
				routes().manage(post({ action: 'remove', id: 'abc', password: 'x' }), ports),
			),
		).toBe(409);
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

		const options = () => status(routes().manage(post({ action: 'options' }), ports));

		expect(await options()).toBe(200);
		expect(await attempt()).toBe(200);
		world.record = { ...record };
		expect(await attempt()).toBe(422);
		world.fresh = false;
		expect(await attempt()).toBe(423);
		world.record = passwordless;
		expect(await options()).toBe(423);
		// An account with a password gives it when the passkey is saved.
		world.record = { ...record };
		expect(await options()).toBe(200);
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

	test('a suspended or unverified account does not sign in with its passkey', async () => {
		const answer = async (body: object) => {
			const response = await routes().signIn(post({ email, mode: 'session', ...body }), ports);

			return [response.status, response.headers.has('set-cookie'), await response.json()];
		};

		expect((await answer({ assertion: {} })).slice(0, 2)).toEqual([200, true]);
		world.candidate = null;
		const unknown = [await answer({}), await answer({ assertion: {} })];

		world.candidate = { ...record };
		for (const changed of [{ is_active: false }, { email_verified_at: null }]) {
			world.record = Object.assign({ ...record }, changed);
			expect([await answer({}), await answer({ assertion: {} })]).toEqual(unknown);
		}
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

describe('attempt limits', () => {
	const email = 'user@example.test';

	const password = (address: string) =>
		runWithRequestMeta({ ipAddress: address, userAgent: null }, () =>
			world.admit?.(new Request(`${ORIGIN}/login`), email),
		);

	const from = (address: string, run: () => Promise<Response>) =>
		runWithRequestMeta({ ipAddress: address, userAgent: null }, () => status(run()));

	const passkey = (body: object, address = '192.0.2.1') =>
		from(address, () => routes().signIn(post({ email, mode: 'session', ...body }), ports));

	beforeEach(() => {
		world.admit = createCredentialAdmission(createMemoryThrottleStore(), {
			maxAttempts: 5,
			decaySeconds: 900,
		});
	});

	test('verified passkey sign-ins never run into the limit, and refused ones do', async () => {
		for (let round = 0; round < 60; round++) {
			expect([await passkey({}), await passkey({ assertion: {} })]).toEqual([200, 200]);
		}

		state.authenticate = false;

		const refused = [];

		for (let attempt = 0; attempt < 5; attempt++) {
			refused.push(await passkey({}), await passkey({ assertion: {} }));
		}

		refused.push(await passkey({}));
		expect(refused).toEqual([...Array(5).fill([200, 422]).flat(), 429]);
		expect(world.events).toEqual([
			...Array(5).fill('login:denied:passkey'),
			'login:rate-limited:passkey',
		]);
	});

	test('a passkey and a password never spend each other\u2019s attempts', async () => {
		// The account's total is used up.
		for (let address = 0; address < 25; address++) {
			expect(await password(`198.51.100.${address}`)).toBeUndefined();
		}

		expect((await password('192.0.2.1'))?.status).toBe(429);
		expect([await passkey({}), await passkey({ assertion: {} })]).toEqual([200, 200]);

		state.authenticate = false;

		for (let attempt = 0; attempt < 10; attempt++) {
			await passkey({ assertion: {} }, '192.0.2.2');
		}

		expect(await passkey({}, '192.0.2.2')).toBe(429);
		world.admit = createCredentialAdmission(createMemoryThrottleStore(), {
			maxAttempts: 1,
			decaySeconds: 900,
		});
		expect(await passkey({})).toBe(200);
		expect(await password('192.0.2.1')).toBeUndefined();
	});

	test('wrong codes after a passkey are limited for the account across addresses', async () => {
		world.record = { ...record, mfa_enabled: true };
		const signIn = (address: string) => passkey({ assertion: {}, mfa_code: '123456' }, address);

		for (let round = 0; round < 60; round++) {
			expect(await signIn('192.0.2.1')).toBe(200);
		}

		world.mfaOk = false;

		const statuses = [];

		for (let address = 0; address < 40; address++) {
			statuses.push(await signIn(`198.51.100.${address}`));
		}

		expect(statuses).toEqual([...Array(25).fill(422), ...Array(15).fill(429)]);
		expect(world.events).toEqual([
			...Array(25).fill('login:denied:passkey'),
			...Array(15).fill('login:rate-limited:passkey'),
		]);
		// Nothing was guessed without a code, and the password's attempts are untouched.
		expect(await passkey({ assertion: {} })).toBe(422);
		expect(await password('192.0.2.9')).toBeUndefined();
	});

	test('a password proof that manages passkeys keeps its attempt only when refused', async () => {
		const remove = (body: object) =>
			from('192.0.2.1', () =>
				routes().manage(post({ action: 'remove', id: 'abc', ...body }), ports),
			);

		for (let round = 0; round < 12; round++) {
			expect(await remove({ password: 'secret' })).toBe(200);
		}

		const passwordless = { ...record, password: null };

		Object.assign(world, { candidate: passwordless, record: passwordless, fresh: true });

		for (let round = 0; round < 12; round++) {
			expect(await remove({})).toBe(200);
		}

		Object.assign(world, { candidate: { ...record }, fresh: false, passwordOk: false });

		const refused = [];

		for (let attempt = 0; attempt < 6; attempt++) {
			refused.push(await remove({ password: 'wrong' }));
		}

		expect(refused).toEqual([422, 422, 422, 422, 422, 429]);
	});
});

test('every refused passkey sign-in is a security event, and options for nobody are stored', async () => {
	const signIn = (body: object) =>
		status(routes().signIn(post({ email: 'user@example.test', mode: 'session', ...body }), ports));

	world.candidate = null;
	unowned.length = 0;
	expect(await signIn({})).toBe(200);
	expect(unowned).toEqual([[null, 'session', 'default']]);
	expect(await signIn({ assertion: {} })).toBe(422);
	world.candidate = { ...record };
	world.mfaOk = false;
	expect(await signIn({ assertion: {} })).toBe(422);
	world.sso = true;
	expect(await signIn({ assertion: {} })).toBe(422);
	expect(world.events).toEqual(Array(3).fill('login:denied:passkey'));
});
