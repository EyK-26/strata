/**
 * What the account routes promise, whoever asks: the work a sign-in does does not depend on the
 * address, a proof is good once, and an attempt is given back after a success alone.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	spyOn,
	test,
} from 'bun:test';

import { SQL } from 'bun';

import { CORE_HTTP_THROTTLE_STORE_TOKEN } from '#core/contracts/serviceTokens';
import { defineModel } from '#core/database/modelAuthoring';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { generateRecoveryCodes, hashRecoveryCode } from '#core/security/recoveryCodes';
import { generateTotp } from '#core/security/totp';

import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import {
	type TestCalls,
	type TestResponse,
	type TestUser,
	useApplication,
} from '../../src/bootstrap/testing';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { accountApplication } from '../helpers/accountApplication';
import { userFields } from '../helpers/accountFlowFixture';
import { inProcess } from '../helpers/openServer';

const API = '/api/v1/auth';

const PEPPER = 'guarantees-token-pepper-of-sufficient-length';

const NEW_PASSWORD = 'Another-long-password-1';

/** Attempts one address has before it is told to wait. */
const ATTEMPTS = 3;

/** The longest an API token lives here, and how long it lives unless asked for less. */
const TOKEN_DAYS = 20;

class User extends defineModel({ table: 'users', fields: userFields }) {
	static $fillable = ['name'] as const;
	static $timestamps = false;
}

const directory = accountApplication('guarantees', {
	rls: true,
	environment: {
		AUTH_BASIC_ENABLED: 'true',
		LOGIN_RATE_LIMIT_PER_WINDOW: String(ATTEMPTS),
		API_TOKEN_DEFAULT_EXPIRY_DAYS: String(TOKEN_DAYS),
		TOKEN_HASH_PEPPER: PEPPER,
	},
});

const { wire } = directory;

beforeAll(directory.create);

const app = useApplication({
	root: directory.root,
	app: defineApplication({
		name: 'guarantees',
		workspaces: { subdomains: true },
		auth: defineAuth({ model: User, guards: ['session', 'api'], registration: true }),
	}),
	environment: directory.environment,
});

afterAll(directory.drop);

const verifyPassword = Bun.password.verify.bind(Bun.password);

const hashPassword = Bun.password.hash.bind(Bun.password);

const hash = spyOn(Bun.password, 'hash');

const verify = spyOn(Bun.password, 'verify');

let admin: SQL;

beforeEach(() => {
	const target = new URL(directory.server);

	target.pathname = new URL(app.environment.DATABASE_URL ?? '').pathname;
	admin = new SQL({ ...postgresUrlOptions(target.href), max: 2 });
});

afterEach(() => admin.close());

afterAll(() => {
	hash.mockRestore();
	verify.mockRestore();
});

const basic = (email: string, password: string, code?: string) => ({
	authorization: `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`,
	...(code ? { 'x-mfa-code': code } : {}),
});

/** A browser of its own, so that no earlier session comes along. */
const visitor = () => app.visiting(1);

const signIn = (email: string, password: string, code?: string) =>
	visitor().post(`${API}/login`, { email, password, ...(code ? { mfa_code: code } : {}) });

const issueToken = (email: string, password: string, code?: string) =>
	visitor().post(`${API}/tokens`, { email, password, ...(code ? { mfa_code: code } : {}) });

const basicMe = (email: string, password: string, code?: string) =>
	visitor().get(`${API}/me`, { headers: basic(email, password, code) });

const register = (email: string) =>
	visitor().post(`${API}/register`, { name: 'New', email, password: NEW_PASSWORD });

const changeEmail = (client: TestCalls, user: TestUser, email: string) =>
	client.patch(`${API}/email`, { current_password: user.password, email });

const statuses = (answers: readonly TestResponse[]) => answers.map(({ status }) => status).sort();

/** The link of the last mail to an address, as its path on this application. */
function mailedLink(email: string): string {
	const body = app.mail
		.sent()
		.filter((mail) => mail.to === email)
		.at(-1)?.body;

	const link = new URL(/https?:\/\/\S+/.exec(body ?? '')?.[0] ?? '');

	return link.pathname + link.search;
}

async function resetLink(email: string): Promise<string> {
	(await visitor().post(`${API}/forgot-password`, { email })).assertOk();

	return mailedLink(email);
}

/** The database refuses this write until the returned function has run. */
async function refuse(write: string) {
	await admin.unsafe(`CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'The write is refused.'; END $$`);
	await admin.unsafe(`CREATE TRIGGER refuse_write BEFORE ${write}
		FOR EACH ROW EXECUTE FUNCTION refuse_write()`);

	return () => admin.unsafe('DROP FUNCTION refuse_write() CASCADE');
}

/** Returns once a statement of the application waits for a lock. */
async function lockAwaited(): Promise<void> {
	for (;;) {
		const waiting = await admin.unsafe(
			"SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
		);

		if (waiting.length) {
			return;
		}

		await Bun.sleep(5);
	}
}

/** Every way to prove a password, and what it answers when the proof is refused. */
const PASSWORD_PROOFS = [
	{ name: 'a session sign-in', send: signIn, refused: 422 },
	{ name: 'a token sign-in', send: issueToken, refused: 422 },
	{ name: 'a Basic request', send: basicMe, refused: 401 },
] as const;

describe('the work of an answer does not depend on the address', () => {
	/** The answer to a request, the statements it sent and the passwords it hashed. */
	async function work(send: () => Promise<{ readonly status: number; readonly text: string }>) {
		hash.mockClear();
		verify.mockClear();
		const { result, statements } = await wire.record(send);

		return {
			status: result.status,
			body: result.text,
			statements: [...statements],
			hashes: hash.mock.calls.length + verify.mock.calls.length,
		};
	}

	/** Addresses a wrong password is refused for: without an account, and of every kind of account. */
	async function addresses() {
		const [active, second, inactive, passwordless] = [
			await app.user(),
			await app.user({ mfa: true }),
			await app.user(),
			await app.user(),
		];

		await admin.unsafe('UPDATE users SET is_active = false WHERE id = $1', [inactive.id]);
		await admin.unsafe("UPDATE users SET password = '' WHERE id = $1", [passwordless.id]);

		return [active, second, inactive, passwordless].map(({ email }) => email);
	}

	for (const { name, send, refused } of PASSWORD_PROOFS) {
		test(`${name} with a wrong password`, async () => {
			const known = await addresses();

			await send('first@example.test', 'not the password');
			const unknown = await work(() => send('nobody@example.test', 'not the password'));

			expect(unknown).toMatchObject({ status: refused, hashes: 1 });

			for (const email of known) {
				expect(await work(() => send(email, 'not the password'))).toEqual(unknown);
			}
		});
	}

	test('a password reset request, which answers before the account is read', async () => {
		const handle = inProcess({
			routes: app.app.routes,
			env: app.environment,
		});

		const { email } = await app.user();

		const csrf = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(app.environment));

		const { origin } = new URL(app.environment.APP_URL ?? '');

		const send = async (address: string) => {
			const response = await handle(
				new Request(`${origin}${API}/forgot-password`, {
					method: 'POST',
					headers: {
						origin,
						cookie: csrf.cookie.split(';')[0] ?? '',
						'x-csrf-token': csrf.token,
						'content-type': 'application/json',
					},
					body: JSON.stringify({ email: address }),
				}),
			);

			return { status: response.status, text: await response.text() };
		};

		/** With the accounts locked, the work ends at the lookup that waits for them. */
		const requested = async (address: string) => {
			const seen = await admin.begin(async (holder) => {
				await holder.unsafe('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');

				return work(async () => {
					const answer = await send(address);

					await lockAwaited();

					return answer;
				});
			});

			// The harness answers once the mail that was accepted is over.
			await visitor().get(`${API}/me`);

			return seen;
		};

		await send('first@example.test');
		await visitor().get(`${API}/me`);
		const unknown = await requested('nobody@example.test');

		expect(unknown).toMatchObject({ status: 200, body: '{"ok":true}', hashes: 0 });
		expect(await requested(email)).toEqual(unknown);
		expect(app.mail.sent().map(({ to }) => to)).toEqual([email]);
	});
});

describe('a password is verified before the lock and counts for the account under it', () => {
	for (const [name, change] of [
		['moved to another address', "SET email = 'moved@a.test', email_lookup = 'moved@a.test'"],
		['got another password', "SET password = 'changed'"],
		['was deactivated', 'SET is_active = false'],
	] as const) {
		test(`an account that ${name} meanwhile is not signed in`, async () => {
			const user = await app.user();

			verify.mockImplementationOnce(async (...proof) => {
				const verified = await verifyPassword(...proof);

				await admin.unsafe(`UPDATE users ${change} WHERE id = $1`, [user.id]);

				return verified;
			});
			(await signIn(user.email, user.password)).assertStatus(422);
			expect(await admin.unsafe('SELECT id FROM sessions')).toHaveLength(0);
		});
	}

	test('a password reset hashes the new password before it locks the account', async () => {
		const user = await app.user();

		const link = await resetLink(user.email);

		hash.mockClear();
		hash.mockImplementationOnce(async (...input) => {
			// Another connection writes the account's row while the new password is hashed.
			await admin.begin(async (other) => {
				await other.unsafe("SET LOCAL lock_timeout = '2s'");
				await other.unsafe('UPDATE users SET name = name WHERE id = $1', [user.id]);
			});

			return hashPassword(...input);
		});
		(await visitor().post(link, { password: NEW_PASSWORD })).assertOk();
		expect(hash).toHaveBeenCalledTimes(1);
	});

	test('an unknown address never signs in to the account whose row it locks', async () => {
		const user = await app.user();

		await admin.unsafe('DELETE FROM workspace_memberships WHERE user_id = $1', [user.id]);
		await admin.unsafe('UPDATE users SET id = 2147483647 WHERE id = $1', [user.id]);
		(await signIn('nobody@example.test', user.password)).assertStatus(422);
		(await signIn(user.email, user.password)).assertOk();
	});
});

test('a registration has one answer, one password hash and one mail for every address', async () => {
	const { email } = await app.user();

	for (const address of [email, 'free@example.test']) {
		hash.mockClear();
		verify.mockClear();
		const { status, text } = await register(address);

		expect({ status, text }).toEqual({ status: 201, text: '{"ok":true}' });
		expect(hash).toHaveBeenCalledTimes(1);
		expect(verify).not.toHaveBeenCalled();
	}

	expect(app.mail.sent().map(({ to }) => to)).toEqual([email, 'free@example.test']);
});

test('a registration whose link cannot be stored leaves nothing and can be repeated', async () => {
	const accept = await refuse('INSERT ON auth_one_time_tokens');

	(await register('new@example.test')).assertStatus(500);
	expect(await admin.unsafe('SELECT id FROM users')).toHaveLength(0);
	expect(app.mail.sent()).toHaveLength(0);
	await accept();
	expect((await register('new@example.test')).status).toBe(201);
	expect(app.mail.sent()).toHaveLength(1);
	(await signIn('new@example.test', NEW_PASSWORD)).assertOk();
});

test('an API token lives as long as the application allows at most, and that long by default', async () => {
	const { email, password } = await app.user();

	const issue = (days?: number) =>
		visitor().post(`${API}/tokens`, {
			email,
			password,
			...(days === undefined ? {} : { expires_in_days: days }),
		});

	const lifetimes = () =>
		admin.unsafe(
			'SELECT round(extract(epoch FROM expires_at - now()) / 86400)::int AS days FROM api_tokens ORDER BY id',
		);

	(await issue(TOKEN_DAYS + 1)).assertStatus(422);
	expect(await admin.unsafe('SELECT id FROM api_tokens')).toHaveLength(0);
	const issued = (await issue(2)).assertOk().json as { token: string };

	const unasked = (await issue()).assertOk().json as { expires_at: string };

	expect([...(await lifetimes())]).toEqual([{ days: 2 }, { days: TOKEN_DAYS }]);

	const [stored] = await admin.unsafe<{ expires_at: Date }[]>(
		'SELECT expires_at FROM api_tokens ORDER BY id DESC LIMIT 1',
	);

	expect(new Date(unasked.expires_at)).toEqual(new Date(stored?.expires_at ?? 0));

	const me = () =>
		visitor().get(`${API}/me`, { headers: { authorization: `Bearer ${issued.token}` } });

	(await me()).assertOk();

	try {
		setSystemTime(new Date(Date.now() + 2 * 86_400_000 + 1000));
		(await me()).assertUnauthorized();
	} finally {
		setSystemTime();
	}
});

test('a Basic request is signed in with the whole proof alone', async () => {
	const [user, second] = [await app.user(), await app.user({ mfa: true })];

	const answer = await basicMe(user.email, user.password);

	answer.assertOk();
	expect(JSON.parse(answer.text)).toMatchObject({ id: user.id, email: user.email });

	for (const { status } of [
		await basicMe(second.email, second.password),
		await basicMe(second.email, second.password, '000000'),
		await basicMe('', user.password),
		await basicMe(`${user.email}\0`, user.password),
		await visitor().get(`${API}/me`, { headers: { authorization: 'Basic ' } }),
		await visitor().get(`${API}/me`, {
			headers: { authorization: `Basic ${Buffer.from('nocolon').toString('base64')}` },
		}),
	]) {
		expect(status).toBe(401);
	}

	(await basicMe(second.email, second.password, second.code())).assertOk();
});

describe('a proof is good once', () => {
	for (const { name, send, refused } of PASSWORD_PROOFS) {
		test(`the second factor of ${name}`, async () => {
			const user = await app.user({ mfa: true });

			const [recovery = '', kept = ''] = generateRecoveryCodes(2);

			await admin.unsafe('UPDATE users SET mfa_recovery_codes = $1 WHERE id = $2', [
				JSON.stringify([recovery, kept].map((code) => hashRecoveryCode(code, PEPPER))),
				user.id,
			]);

			for (const code of [user.code(), recovery]) {
				const attempt = () => send(user.email, user.password, code);

				expect(statuses(await Promise.all([attempt(), attempt()]))).toEqual([200, refused]);
				expect((await attempt()).status).toBe(refused);
				// The refused attempts are spent; the next code starts afresh.
				app.app.context.container.resolve(CORE_HTTP_THROTTLE_STORE_TOKEN).clear();
			}

			expect((await send(user.email, user.password, kept)).status).toBe(200);
		});
	}

	for (const { name, send } of PASSWORD_PROOFS) {
		test(`the second factor of ${name} whose write failed stays good`, async () => {
			const user = await app.user({ mfa: true });

			const code = user.code();

			const accept = await refuse('UPDATE OF mfa_last_totp_step ON users');

			expect((await send(user.email, user.password, code)).status).toBeGreaterThanOrEqual(500);
			await accept();
			(await send(user.email, user.password, code)).assertOk();
		});
	}

	test('the second factor that regenerated the recovery codes', async () => {
		const user = await app.user({ mfa: true });

		const code = user.code();

		const client = app.actingAs(user);

		(await client.post(`${API}/confirm-password`, { password: user.password })).assertOk();
		(
			await client.post(`${API}/mfa/management`, {
				action: 'regenerate',
				password: user.password,
				code,
			})
		).assertOk();
		expect((await signIn(user.email, user.password, code)).status).toBe(422);
	});

	test('a password reset link', async () => {
		const user = await app.user();

		const link = await resetLink(user.email);

		const click = (password: string) => visitor().post(link, { password });

		const passwords = [`${NEW_PASSWORD}-a`, `${NEW_PASSWORD}-b`];

		const answers = await Promise.all(passwords.map(click));

		expect(statuses(answers)).toEqual([200, 403]);
		expect((await click(NEW_PASSWORD)).status).toBe(403);

		// The password is the one of the click that was accepted.
		for (const [index, { status }] of answers.entries()) {
			expect((await signIn(user.email, passwords[index] ?? '')).status).toBe(
				status === 200 ? 200 : 422,
			);
		}
	});

	test('a mailed link that a newer one replaced', async () => {
		const user = await app.user();

		const first = await resetLink(user.email);

		const second = await resetLink(user.email);

		(await visitor().post(first, { password: NEW_PASSWORD })).assertStatus(403);
		(await visitor().post(second, { password: NEW_PASSWORD })).assertOk();
	});

	test('a password reset link whose write failed stays good', async () => {
		const user = await app.user();

		const link = await resetLink(user.email);

		// The sessions are revoked after the new password is written: it goes with them.
		const accept = await refuse('UPDATE OF auth_version ON users');

		(await visitor().post(link, { password: NEW_PASSWORD })).assertStatus(500);
		await accept();
		(await signIn(user.email, user.password)).assertOk();
		(await visitor().post(link, { password: NEW_PASSWORD })).assertOk();
		(await signIn(user.email, NEW_PASSWORD)).assertOk();
	});

	test('a link to a new address whose write failed stays good', async () => {
		const user = await app.user();

		const client = app.actingAs(user);

		(await changeEmail(client, user, 'moved@example.test')).assertOk();
		const link = mailedLink('moved@example.test');

		const accept = await refuse('UPDATE OF email_verified_at ON users');

		(await client.post(link)).assertStatus(500);
		await accept();
		(await client.post(link)).assertOk();
		(await signIn('moved@example.test', user.password)).assertOk();
		(await signIn(user.email, user.password)).assertStatus(422);
	});
});

describe('a credential ends with the state of its account', () => {
	const me = (client: TestCalls) => client.get(`${API}/me`);

	async function credentials() {
		const user = await app.user();

		const clients = [
			app.actingAs(user),
			app.actingAs(user),
			app.actingAs(user, { abilities: [] }),
		] as const;

		expect(statuses(await Promise.all(clients.map(me)))).toEqual([200, 200, 200]);

		return { user, clients };
	}

	test('a password change ends every session, token and mailed link of the account', async () => {
		const other = app.actingAs(await app.user());

		const { user, clients } = await credentials();

		const link = await resetLink(user.email);

		(
			await clients[0].patch(`${API}/password`, {
				current_password: user.password,
				password: NEW_PASSWORD,
			})
		).assertOk();
		expect(statuses(await Promise.all(clients.map(me)))).toEqual([401, 401, 401]);
		(await visitor().post(link, { password: `${NEW_PASSWORD}-c` })).assertForbidden();
		(await signIn(user.email, NEW_PASSWORD)).assertOk();
		(await me(other)).assertOk();
	});

	test('a mailed link does nothing for a suspended account', async () => {
		const user = await app.user();

		const link = await resetLink(user.email);

		await admin.unsafe('UPDATE users SET is_active = false WHERE id = $1', [user.id]);
		(await visitor().post(link, { password: NEW_PASSWORD })).assertForbidden();
		await admin.unsafe('UPDATE users SET is_active = true WHERE id = $1', [user.id]);
		(await signIn(user.email, user.password)).assertOk();
	});

	test('a suspended member and an owner without a verified address are issued no token with abilities', async () => {
		const owner = () => app.user({ role: 'owner', mfa: true });

		const [active, suspended, unverified] = [await owner(), await owner(), await owner()];

		const issue = (user: TestUser) =>
			visitor().post(`${API}/tokens`, {
				email: user.email,
				password: user.password,
				mfa_code: user.code(),
				abilities: ['workspace:manage'],
			});

		await admin.unsafe("UPDATE workspace_memberships SET status = 'suspended' WHERE user_id = $1", [
			suspended.id,
		]);
		await admin.unsafe('UPDATE users SET email_verified_at = NULL WHERE id = $1', [unverified.id]);
		(await issue(suspended)).assertForbidden();
		// Without a verified address an owner has the abilities of a member.
		(await issue(unverified)).assertStatus(422);
		expect(await admin.unsafe('SELECT id FROM api_tokens')).toHaveLength(0);
		(await issue(active)).assertOk();
	});

	test('an authenticator setup begun before a password change enrols nothing', async () => {
		const user = await app.user();

		const confirmed = async (password: string) => {
			const client = app.actingAs(user);

			(await client.post(`${API}/confirm-password`, { password })).assertOk();

			return client;
		};

		const begin = async (client: TestCalls) =>
			(await client.get(`${API}/mfa`)).assertOk().json as { secret: string; setupToken: string };

		const enrol = (client: TestCalls, { secret, setupToken }: Awaited<ReturnType<typeof begin>>) =>
			client.post(`${API}/mfa`, { setupToken, code: generateTotp(secret) });

		const earlier = await confirmed(user.password);

		const stale = await begin(earlier);

		(
			await earlier.patch(`${API}/password`, {
				current_password: user.password,
				password: NEW_PASSWORD,
			})
		).assertOk();

		const later = await confirmed(NEW_PASSWORD);

		(await enrol(later, stale)).assertStatus(422);
		(await enrol(later, await begin(later))).assertOk();
	});

	test('a session of an earlier epoch is refused, and every credential of an inactive account', async () => {
		const { user, clients } = await credentials();

		const answers = async () => (await Promise.all(clients.map(me))).map(({ status }) => status);

		await admin.unsafe('UPDATE users SET auth_version = auth_version + 1 WHERE id = $1', [user.id]);
		// A token is revoked by its own row, not by the epoch.
		expect(await answers()).toEqual([401, 401, 200]);
		await admin.unsafe('UPDATE users SET is_active = false WHERE id = $1', [user.id]);
		expect(await answers()).toEqual([401, 401, 401]);
	});

	for (const [path, send] of [
		['verification-notification', (client) => client.post(`${API}/verification-notification`)],
		[
			'confirm-password',
			(client, { password }) => client.post(`${API}/confirm-password`, { password }),
		],
		[
			'password',
			(client, { password }) =>
				client.patch(`${API}/password`, { current_password: password, password: NEW_PASSWORD }),
		],
	] satisfies [string, (client: TestCalls, user: TestUser) => Promise<TestResponse>][]) {
		test(`${path} is refused when the account changed after the request was admitted`, async () => {
			const user = await app.user({ verified: path !== 'verification-notification' });

			const client = app.actingAs(user);

			(await me(client)).assertOk();

			const { sent } = await admin.begin(async (holder) => {
				await holder.unsafe('UPDATE users SET auth_version = auth_version + 1 WHERE id = $1', [
					user.id,
				]);
				const answer = send(client, user);

				// The request has read its account and waits for the row.
				await lockAwaited();

				return { sent: answer };
			});

			(await sent).assertStatus(409);
			expect(app.mail.sent()).toHaveLength(0);
			(await signIn(user.email, user.password)).assertOk();
		});
	}

	test('signing out ends the presented credential alone', async () => {
		const {
			user,
			clients: [session, other, token],
		} = await credentials();

		const otherToken = app.actingAs(user, { abilities: [] });

		(await me(otherToken)).assertOk();

		/** How many cookies the browser is told to replace. */
		const signOut = async (client: TestCalls) => {
			const answer = await client.post(`${API}/logout`);

			answer.assertOk();

			return answer.headers.getSetCookie().length;
		};

		expect(await signOut(token)).toBe(0);
		expect((await me(token)).status).toBe(401);
		expect((await me(otherToken)).status).toBe(200);
		expect((await me(session)).status).toBe(200);
		expect(await signOut(session)).toBe(2);
		expect((await me(session)).status).toBe(401);
		expect((await me(other)).status).toBe(200);
		// A browser whose session is over is cleared as well.
		expect(await signOut(session)).toBe(2);
		// A Basic request has nothing to end.
		const basicAnswer = await visitor().post(`${API}/logout`, undefined, {
			headers: basic(user.email, user.password),
		});

		basicAnswer.assertOk();
		expect(basicAnswer.headers.getSetCookie()).toEqual([]);
	});
});

describe('an attempt is given back after a success alone', () => {
	for (const { name, send, refused } of PASSWORD_PROOFS) {
		test(name, async () => {
			const user = await app.user();

			for (let attempt = 0; attempt <= ATTEMPTS; attempt++) {
				expect((await send(user.email, user.password)).status).toBe(200);
			}

			for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
				expect((await send(user.email, 'not the password')).status).toBe(refused);
			}

			(await send(user.email, user.password)).assertStatus(429);
		});

		test(`${name} with a second factor that was used`, async () => {
			const user = await app.user({ mfa: true });

			const code = user.code();

			(await send(user.email, user.password, code)).assertOk();

			for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
				expect((await send(user.email, user.password, code)).status).toBe(refused);
			}

			(await send(user.email, user.password, code)).assertStatus(429);
		});
	}

	test('asking for the address of another account', async () => {
		const user = await app.user();

		const taken = await app.user();

		const client = app.actingAs(user);

		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			(await changeEmail(client, user, taken.email)).assertStatus(409);
		}

		(await changeEmail(client, user, 'free@example.test')).assertStatus(429);
	});

	test('asking for a mail to a free address', async () => {
		const user = await app.user();

		const client = app.actingAs(user);

		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			(await changeEmail(client, user, `free-${attempt}@example.test`)).assertOk();
		}

		(await changeEmail(client, user, 'free@example.test')).assertStatus(429);
		expect(app.mail.sent()).toHaveLength(ATTEMPTS);
	});
});
