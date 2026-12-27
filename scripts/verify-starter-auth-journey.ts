/** External installed app, actual HTTP/CSRF and SMTP through an owned Mailpit.
 * STARTER_JOURNEY_PARENT selects where the app is generated. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ExecutionPersistence, PersistenceInvocation } from '#core/contracts/persistence';
import type { ServiceDeclaration } from '#core/contracts/services';
import type {
	ModelEffectsDeclaration,
	TransactionalModelListener,
} from '#core/database/definitions';
import type { AuthoredModelClass, Model } from '#core/database/model';
import type { TransactionSession } from '#core/database/session';

import {
	availablePort,
	createChildSupervisor,
	throwFailures,
} from '../tests/helpers/childSupervisor';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import { csrfCookieValue, jsonCsrfHeaders, mergeCookies } from '../tests/helpers/jsonCsrf';
import { startOwnedMailpit } from '../tests/helpers/ownedMailpit';
import {
	guardRegressionProfiles,
	starterJourneyProfiles,
} from '../tests/helpers/starterJourneyProfiles';

import { encryptAccountEmails, loadGeneratedApp } from './generated-app.ts';

const internal = process.argv.includes('--internal-guard');

const selectedProfile = (internal ? guardRegressionProfiles : starterJourneyProfiles).find(
	(item) => item.name === process.argv[2],
);

assert.ok(selectedProfile, 'Choose a registered starter journey profile.');
const profile = selectedProfile;

const provision = profile.name === 'api-token-none' || profile.name === 'react-cookie-none';

const operator = { email: 'operator@example.test', password: 'Provisioned!Password456' };

const resetRace = process.argv.includes('--reset-race');

const fixture = await createGeneratedSecurityApp(
	profile.tenancy,
	[
		`--frontend=${profile.frontend}`,
		`--auth=${profile.auth}`,
		`--tenancy=${profile.tenancy}`,
		'--mail=smtp',
		'--cache=array',
		'--queue=sync',
		'--no-scim',
		'--no-metrics',
		'--no-docker',
	],
	{
		sources: true,
		publicProfile: !internal,
		parentDirectory: process.env.STARTER_JOURNEY_PARENT,
		runtimeRole: 'dedicated',
	},
);

await encryptAccountEmails(fixture.app);

const container = `strata-signup-mail-${crypto.randomUUID()}`;

let mail: Awaited<ReturnType<typeof startOwnedMailpit>> | undefined;

let stop: (() => Promise<void>) | undefined;

const cwd = process.cwd();

const previousEnvironment = { ...process.env };

const failures: unknown[] = [];

let invoke: PersistenceInvocation | undefined;

// SIGTERM lets the in-flight body unwind (including migration/stream settlement) before its
// ordinary finally tears down owners. Never drop fixtures under live work.
const supervisor = createChildSupervisor({
	interruption: 'SMTP journey interrupted by SIGTERM',
	failures,
});

let completedMessage: string | undefined;

const journeyFetch = supervisor.fetch;

async function closeApplication(): Promise<void> {
	const close = stop;

	stop = undefined;
	invoke = undefined;
	await close?.();
}

async function all<T>(promises: readonly Promise<T>[]): Promise<T[]> {
	const settled = await Promise.allSettled(promises);

	throwFailures(
		settled.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
		'Concurrent journey clients failed.',
	);

	return settled.map((result) => {
		assert.equal(result.status, 'fulfilled');

		return result.value;
	});
}

function docker(args: string[]) {
	const result = Bun.spawnSync(['docker', ...args], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: { ...process.env },
		timeout: 30000,
	});

	assert.equal(
		result.exitCode,
		0,
		`Owned Mailpit command failed: ${new TextDecoder().decode(result.stderr)}`,
	);

	return new TextDecoder().decode(result.stdout).trim();
}

let cleanupPromise: Promise<void> | undefined;

function cleanup(): Promise<void> {
	cleanupPromise ??= (async () => {
		const errors: unknown[] = [];

		try {
			await closeApplication();
		} catch (error) {
			errors.push(error);
		}
		try {
			await mail?.close();
		} catch (error) {
			errors.push(error);
		}
		try {
			process.chdir(cwd);
		} catch (error) {
			errors.push(error);
		}
		try {
			for (const key of Object.keys(process.env)) {
				if (!(key in previousEnvironment)) {
					delete process.env[key];
				}
			}

			Object.assign(process.env, previousEnvironment);
		} catch (error) {
			errors.push(error);
		}
		try {
			await fixture.close();
		} catch (error) {
			errors.push(error);
		}
		throwFailures(errors, 'Journey owned resource cleanup failed.');
	})();

	return cleanupPromise;
}

try {
	// Docker is authoritative about admission; created-but-unstarted containers
	// are owned and cleaned before a narrow port-collision retry.
	mail = await startOwnedMailpit(docker, container);
	const mailApi = `http://127.0.0.1:${mail.httpPort}`;

	const mailPort = String(mail.smtpPort);

	let ready = false;

	for (let n = 0; n < 100; n++) {
		try {
			ready = (await journeyFetch(`${mailApi}/readyz`)).ok;
		} catch {}

		if (ready) {
			break;
		}

		await Bun.sleep(50);
	}

	assert.ok(ready, 'Owned Mailpit must become ready.');
	const port = await availablePort('Journey origin probe and cleanup failed.');

	const origin = `http://127.0.0.1:${port}`;

	Object.assign(process.env, {
		DATABASE_URL: fixture.runtimeUrl,
		APP_DATABASE_URL: fixture.runtimeUrl,
		OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
		MIGRATION_DATABASE_URL: fixture.migrationUrl,
		APP_ENV: 'local',
		APP_DEBUG: 'false',
		APP_URL: origin,
		FRONTEND_MODE: profile.frontend,
		APP_KEY_PREFIX: 'journey',
		APP_NAME: 'Starter qualification',
		TENANCY_DRIVER: profile.tenancy,
		AUTH_DEV_HEADERS: 'false',
		TENANCY_DEV_HEADERS: 'false',
		REDIS_URL: '',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'smtp',
		MAIL_HOST: '127.0.0.1',
		MAIL_PORT: mailPort,
		MAIL_SECURE: 'false',
		MAIL_ALLOW_INSECURE_LOCAL: 'true',
		MAIL_FROM: 'qualification@example.test',
		MAIL_USERNAME: '',
		MAIL_PASSWORD: '',
		SESSION_SECRET: 'qualification-session-secret-at-least-32-characters',
		TOKEN_HASH_PEPPER: 'qualification-token-pepper',
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			version: 2,
			activeKeyId: 'fixture',
			encryptionKeys: { fixture: 'a'.repeat(64) },
			lookupKey: Buffer.alloc(32, 241).toString('hex'),
		}),
		OTEL_SDK_DISABLED: 'true',
	});
	delete process.env.STRATA_SCHEMA;
	delete process.env.KMS_ENCRYPTION_ACTIVE_KEY;
	process.chdir(fixture.app);
	const migration = Bun.spawn(
		[
			process.execPath,
			join(fixture.app, 'node_modules/.bin/strata'),
			'migrate',
			...(provision ? [] : ['--seed']),
		],
		{
			cwd: fixture.app,
			env: process.env,
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 60000,
		},
	);

	const migrationResults = await Promise.allSettled([
		migration.exited,
		new Response(migration.stdout).text(),
		new Response(migration.stderr).text(),
	]);

	throwFailures(
		migrationResults.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
		'Journey migration process/streams failed.',
	);
	const [code, out, err] = migrationResults.map((result) => {
		assert.equal(result.status, 'fulfilled');

		return result.value;
	});

	assert.equal(code, 0, `${out}${err}`);
	for (const key of [
		'MIGRATION_DATABASE_URL',
		'RLS_TEST_DATABASE_URL',
		'POSTGRES_PASSWORD',
		'STRATA_APP_PASSWORD',
	]) {
		delete process.env[key];
	}

	if (provision) {
		const command = Bun.spawn(
			[
				process.execPath,
				join(fixture.app, 'node_modules/.bin/strata'),
				'auth:provision-admin',
				'--email',
				operator.email,
				'--name',
				'Initial Operator',
				'--password-stdin',
			],
			{
				cwd: fixture.app,
				env: { ...process.env },
				stdin: 'pipe',
				stdout: 'ignore',
				stderr: 'inherit',
				timeout: 10000,
			},
		);

		command.stdin.write(`${operator.password}\n`);
		command.stdin.end();
		assert.equal(await command.exited, 0, 'initial administrator command');
	}

	const { boot: bootGenerated } = await loadGeneratedApp(fixture.app);

	const User: AuthoredModelClass<UserFields, 'id', Model<UserFields, 'id'>> = (
		await import(join(fixture.app, 'src/models/User.ts'))
	).User;

	const AuthOneTimeToken: AuthoredModelClass<TokenFields, 'id', Model<TokenFields, 'id'>> = (
		await import(fixture.resolve('#bootstrap/auth/accountModels'))
	).AuthOneTimeToken;

	const { createServiceToken } = (await import(
		fixture.resolve('#core/contracts/token')
	)) as typeof import('#core/contracts/token');

	const { valueService } = (await import(
		fixture.resolve('#core/contracts/services')
	)) as typeof import('#core/contracts/services');

	const { modelEffects } = (await import(
		fixture.resolve('#core/database/definitions')
	)) as typeof import('#core/database/definitions');

	const { generateTotp } = await import(fixture.resolve('#core/security/totp'));

	const { accounts: accountDirectory } = await loadGeneratedApp(fixture.app);

	// The configured keyring encrypts account emails, so users are found by their email lookup.
	const accountEmails = accountDirectory.bindEmails(process.env);

	async function bootApplication(
		services: readonly ServiceDeclaration[] = [],
		effects: readonly ModelEffectsDeclaration[] = [],
	) {
		supervisor.signal.throwIfAborted();
		const boot = await bootGenerated({
			migrate: false,
			mode: 'http',
			server: { port, native: { hostname: '127.0.0.1' } },
			services,
			persistence: { modelEffects: effects },
		});

		const owner = boot.application;

		stop = async () => {
			const result = await owner.stop({ reason: 'SMTP journey phase complete' });

			if (!result.successful) {
				throw new Error('Journey application cleanup was not confirmed', { cause: result });
			}
		};
		assert.equal('operations' in boot, false, 'HTTP boot must not expose command operations');
		invoke = boot.invoke;
		assert.ok(boot.server);
		assert.equal(boot.server.url.origin, origin);

		if (profile.frontend === 'api') {
			const apiDocs = await readFile(join(fixture.app, 'docs/API.md'), 'utf8');

			for (const row of apiDocs.matchAll(/\| `(GET|POST)` \| `([^`]+)`/g)) {
				const path = row[2];

				assert.ok(path && path in boot.routes, `Generated docs advertise absent route ${path}.`);
			}
		}
	}

	await bootApplication();

	if (profile.frontend === 'api') {
		for (const path of ['/login', '/register', '/login/mfa', '/account/mfa']) {
			const response = await journeyFetch(origin + path, { redirect: 'manual' });

			assert.equal(response.status, 404, 'API-only applications must not serve browser forms');
			assert.ok(!(await response.text()).includes('<form'));
		}
	}

	type UserFields = {
		id: number;
		tenant_id?: number;
		email: string;
		password: string;
		auth_version: number;
		email_verified_at: Date | string | null;
		mfa_secret: string | null;
		mfa_enabled: number | boolean;
		mfa_recovery_codes: string | null;
	};

	type TokenFields = {
		id: number;
		user_id: number;
		purpose: string;
		consumed_at: Date | string | null;
	};

	const tenant = { id: 1, slug: 'default' };

	const userPredicate = (email: string) => ({
		...accountEmails.emailWhere(email),
		...(profile.tenancy === 'none' ? {} : { tenant_id: tenant.id }),
	});

	const run = <T>(work: (ports: ExecutionPersistence) => Promise<T>) => {
		supervisor.signal.throwIfAborted();
		assert.ok(invoke);

		return invoke(
			{
				kind: 'command',
				tenant: { id: tenant.id },
				actor: { kind: 'system', policy: 'fixture.smtp-journey' },
			},
			work,
		);
	};

	const withSelected = <T>(work: (selected: TransactionSession) => Promise<T>) =>
		run(({ database, policy }) =>
			profile.tenancy === 'rls'
				? policy.run(database, { kind: 'tenant', tenantId: tenant.id }, work)
				: database.transaction(work),
		);

	const withModels = <T>(
		work: (
			users: import('#core/database/definitions').BoundModel<
				UserFields,
				'id',
				Model<UserFields, 'id'>
			>,
			tokens: import('#core/database/definitions').BoundModel<
				TokenFields,
				'id',
				Model<TokenFields, 'id'>
			>,
		) => Promise<T>,
	) => withSelected((selected) => work(selected.model(User), selected.model(AuthOneTimeToken)));

	const cookieAuth = profile.auth.includes('cookie');

	const browser = cookieAuth && profile.frontend === 'react';

	const guestCredentials = () =>
		cookieAuth ? jsonCsrfHeaders(origin) : Promise.resolve({ token: '', cookie: '', headers: {} });

	const csrf = await guestCredentials();

	let cookie = csrf.cookie;

	function requestProof(cookieHeader: string): { token: string; headers: Record<string, string> } {
		const token = csrfCookieValue(cookieHeader);

		if (cookieAuth) {
			assert.ok(token, 'Cookie-capable requests require the current CSRF token.');

			return { token, headers: { cookie: cookieHeader, origin, 'x-csrf-token': token } };
		}

		// A bearer client keeps no cookie at all.
		assert.equal(cookieHeader, '');

		return { token: '', headers: {} };
	}

	if (!cookieAuth) {
		const absent = await journeyFetch(`${origin}/api/v1/auth/csrf`, { redirect: 'manual' });

		assert.equal(absent.status, 404, 'Stateless auth exposes no CSRF issuance route.');
		assert.deepEqual(absent.headers.getSetCookie(), []);
	}

	const email = `journey-${crypto.randomUUID()}@example.test`;

	const password = 'Original!Password123',
		replacement = ' Replacement!📦e\u0301Password456 ';

	// What a token client keeps from confirming its password.
	let confirmation = '';

	async function request(
		path: string,
		body?: Record<string, string>,
		browserRequest = browser,
		explicitCookie = cookie,
		bearer?: string,
		method = body ? 'POST' : 'GET',
	) {
		const proof = requestProof(explicitCookie);

		const currentClient = explicitCookie === cookie;

		const response = await journeyFetch(`${origin}${path}`, {
			method,
			redirect: 'manual',
			signal: AbortSignal.timeout(10000),
			headers: {
				...proof.headers,
				...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
				...(bearer && confirmation ? { 'x-password-confirmation': confirmation } : {}),
				accept: browserRequest ? 'text/html' : 'application/json',
				...(body
					? {
							'content-type': browserRequest
								? 'application/x-www-form-urlencoded'
								: 'application/json',
						}
					: {}),
			},
			body: body
				? browserRequest
					? new URLSearchParams({ ...body, _token: proof.token })
					: JSON.stringify(body)
				: undefined,
		});

		if (currentClient) {
			cookie = mergeCookies(response, cookie);
		}

		return response;
	}

	async function status(response: Response, expected: number, label: string) {
		const body = await response.text();

		if (response.headers.get('content-type')?.includes('application/json')) {
			assert.match(response.headers.get('cache-control') ?? '', /(?:^|[ ,])no-store(?:$|[ ,])/);
		}

		assert.equal(response.status, expected, `${profile.name}: ${label}: ${body.slice(0, 300)}`);

		return body;
	}

	type InboxMessage = { ID: string; Subject: string; To: { Address: string }[] };

	async function inbox(signal?: AbortSignal): Promise<InboxMessage[]> {
		const response = await journeyFetch(`${mailApi}/api/v1/messages`, { signal });

		assert.ok(response.ok, `Owned SMTP inbox returned HTTP ${response.status}.`);
		const list = (await response.json()) as { messages: InboxMessage[] };

		return list.messages;
	}

	async function inboxIds(): Promise<ReadonlySet<string>> {
		return new Set((await inbox()).map(({ ID }) => ID));
	}

	/** The inbox as soon as it is as expected, or after ten seconds: mail is sent after the answer. */
	async function inboxOnce(expected: (messages: readonly InboxMessage[]) => boolean) {
		const deadline = performance.now() + 10000;

		let messages = await inbox();

		while (!expected(messages) && performance.now() < deadline) {
			await Bun.sleep(50);
			messages = await inbox();
		}

		return messages;
	}

	async function mailLink(subject: string, recipient = email, existingIds?: ReadonlySet<string>) {
		const matches = (item: InboxMessage) =>
			item.Subject === subject &&
			!existingIds?.has(item.ID) &&
			item.To.some((to) => to.Address === recipient);

		const message = (await inboxOnce((messages) => messages.some(matches))).find(matches);

		assert.ok(message, `Actual SMTP must deliver ${subject} to this owned recipient.`);
		const full = (await (await journeyFetch(`${mailApi}/api/v1/message/${message.ID}`)).json()) as {
			Text: string;
		};

		const link = String(full.Text).match(/https?:\/\/[^\s]+/)?.[0];

		assert.ok(link, 'SMTP message must carry a signed actionable link.');
		const url = new URL(link);

		assert.equal(url.origin, origin);

		return `${url.pathname}${url.search}`;
	}

	/** Subjects of the mail to an address, once there are `count` of them. */
	async function deliveredTo(recipient: string, count: number) {
		const own = (messages: readonly InboxMessage[]) =>
			messages.filter((item) => item.To.some((to) => to.Address === recipient));

		return own(await inboxOnce((messages) => own(messages).length >= count))
			.map(({ Subject }) => Subject)
			.sort();
	}

	const verification = 'Verify your email';

	/** One verification for the account, and a notice for each later sign-up with its address. */
	const signedUpTwice = [verification, 'You already have an account'];

	if (provision) {
		const loginPath = '/api/v1/auth/login';

		const session = JSON.parse(
			await status(await request(loginPath, operator, false), 200, 'initial administrator login'),
		);

		const bearer = cookieAuth ? undefined : session.token;

		if (!cookieAuth) {
			assert.ok(bearer);
		}

		const authenticated = (path: string, body?: Record<string, string>) =>
			request(`/api/v1/auth/${path}`, body, false, cookie, bearer);

		await status(await authenticated('mfa'), 403, 'verification required before enrollment');
		await status(
			await authenticated('verification-notification', {}),
			200,
			'administrator verification notification',
		);
		const link = await mailLink(verification, operator.email);

		await status(
			await request(link, browser ? undefined : {}, browser, cookie, bearer),
			browser ? 302 : 200,
			'verify provisioned email',
		);

		const confirmed = JSON.parse(
			await status(
				await authenticated('confirm-password', { password: operator.password }),
				200,
				'confirm initial password',
			),
		) as { confirmation?: string };

		confirmation = confirmed.confirmation ?? '';
		assert.equal(confirmation === '', cookieAuth);

		const setup = JSON.parse(
			await status(await authenticated('mfa'), 200, 'provisioned account setup'),
		);

		assert.ok(setup.secret);
		assert.ok(setup.setupToken);
		const beforeEnroll = cookie;

		const enrolled = JSON.parse(
			await status(
				await authenticated('mfa', {
					setupToken: setup.setupToken,
					code: generateTotp(setup.secret),
				}),
				200,
				'administrator enrollment',
			),
		);

		assert.ok(enrolled.recoveryCodes[0]);
		await status(
			await request('/api/v1/auth/mfa', undefined, false, beforeEnroll, bearer),
			401,
			'original credential revoked',
		);

		if (!cookieAuth) {
			assert.ok(enrolled.token);
		}

		await status(
			await request('/api/v1/auth/me', undefined, false, cookie, enrolled.token),
			200,
			'replacement credential authenticates',
		);
		cookie = csrf.cookie;
		await status(
			await request(loginPath, { ...operator, mfa_code: enrolled.recoveryCodes[0] }, false),
			200,
			'administrator assured login',
		);
		cookie = csrf.cookie;
	}

	const register = browser ? '/register' : '/api/v1/auth/register';

	const payload = { name: 'New Starter User', email, password };

	if (cookieAuth) {
		const denied = await journeyFetch(`${origin}${register}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin },
			body: JSON.stringify(payload),
			redirect: 'manual',
		});

		await status(denied, 403, 'missing CSRF signup rejected');
	}

	const registration = await request(register, payload);

	await status(registration, browser ? 302 : 201, 'fresh registration');

	if (!cookieAuth) {
		assert.deepEqual(registration.headers.getSetCookie(), []);
	}

	// Duplicate signup remains neutral and never replaces the original password.
	await status(
		await request(register, { ...payload, password: 'Other!Password789' }),
		browser ? 302 : 201,
		'duplicate registration',
	);
	assert.deepEqual(
		await deliveredTo(email, 2),
		signedUpTwice,
		'Duplicate registration must not send a second token.',
	);
	const readUser = () =>
		withModels(async (User, _tokens) => {
			const user = await User.where(userPredicate(email)).first();

			assert.ok(user);

			if (profile.tenancy !== 'none') {
				assert.equal(user.get('tenant_id'), tenant.id);
			}

			return user;
		});

	const registered = await readUser();

	assert.ok(registered);
	assert.equal(registered.get('email'), email);
	const [stored] = await withSelected((selected) =>
		selected.execute<{ email: string }>({
			text: 'SELECT email FROM users WHERE email_lookup = $1',
			params: [accountEmails.emailIdentifier(email)],
		}),
	);

	assert.match(String(stored?.email), /^enc:v2:/, 'Registration encrypts the email.');
	assert.equal(await Bun.password.verify(password, registered.get('password')), true);
	assert.equal(registered.get('email_verified_at'), null);
	assert.equal(await withModels((User, _tokens) => User.where(userPredicate(email)).count()), 1);
	const verify = await mailLink(verification);

	const loginPath = browser ? '/login' : '/api/v1/auth/login';

	const openLink = (link: string, client = cookie, bearer?: string) =>
		request(link, browser ? undefined : {}, browser, client, bearer);

	async function stillUnverified() {
		assert.equal((await readUser()).get('email_verified_at'), null);
	}

	// Signed out, the link changes nothing: the page asks for a sign-in and keeps the link.
	const signedOut = await openLink(verify);

	await status(signedOut, browser ? 302 : 401, 'signed-out verification');

	if (browser) {
		assert.match(signedOut.headers.get('location') ?? '', /^\/login\?/);
	}

	await stillUnverified();
	const otherAccount = { email: `other-${crypto.randomUUID()}@example.test`, password };

	const otherGuest = await guestCredentials();

	await status(
		await request(register, { name: 'Other', ...otherAccount }, browser, otherGuest.cookie),
		browser ? 302 : 201,
		'another registration',
	);
	const otherLogin = await request(loginPath, otherAccount, browser, otherGuest.cookie);

	const otherCookie = mergeCookies(otherLogin, otherGuest.cookie);

	const otherBody = await status(otherLogin, browser ? 302 : 200, 'another account signs in');

	await status(
		await openLink(
			verify,
			otherCookie,
			cookieAuth ? undefined : (JSON.parse(otherBody) as { token: string }).token,
		),
		403,
		'verification by another account',
	);
	await stillUnverified();
	const login = await request(loginPath, { email, password });

	let token: string | undefined;

	if (browser) {
		await status(login, 302, 'browser login');
		assert.equal(login.headers.get('location'), verify, 'Sign-in leads back to the link.');
	} else if (cookieAuth) {
		await status(login, 200, 'JSON cookie login');
	} else {
		assert.equal(login.status, 200);
		token = ((await login.json()) as { token: string }).token;
		assert.ok(token);
	}

	const tampered = new URL(verify, origin);

	tampered.searchParams.set('token', 'tampered');
	await status(
		await openLink(tampered.pathname + tampered.search, cookie, token),
		403,
		'signature tampering',
	);
	await stillUnverified();
	await status(await openLink(verify, cookie, token), browser ? 302 : 200, 'email verification');
	const replay = await openLink(verify, cookie, token);

	await status(replay, browser ? 302 : 200, 'verification replay');
	assert.ok((await readUser()).get('email_verified_at'));
	assert.equal(
		await withModels((_users, AuthOneTimeToken) =>
			AuthOneTimeToken.where({ user_id: registered.get('id'), purpose: 'email_verify' })
				.whereNull('consumed_at')
				.count(),
		),
		0,
	);

	const oldCookie = cookie;

	const protectedPath = '/api/v1/auth/me';

	async function protectedStatus(expected: number) {
		const response = await journeyFetch(origin + protectedPath, {
			headers: token ? { authorization: `Bearer ${token}` } : { cookie: oldCookie },
			redirect: 'manual',
		});

		await status(response, expected, 'credential validity');
	}

	await protectedStatus(200);

	if (!resetRace && profile.auth.includes('token')) {
		const userId = registered.get('id');

		const tokenPath = cookieAuth ? '/api/v1/auth/tokens' : loginPath;

		const selectedName = 'Logout target';

		const siblingName = 'Independent credential';

		async function issueToken(name: string) {
			const issued = JSON.parse(
				await status(
					await request(tokenPath, { email, password, token_name: name }, false, csrf.cookie),
					200,
					'issue independently named bearer credential',
				),
			) as { token?: string };

			assert.ok(issued.token?.startsWith('strp_'));

			return issued.token;
		}

		const selected = await issueToken(selectedName);

		const sibling = await issueToken(siblingName);

		async function tokenRows() {
			return run(({ database, policy }) => {
				const inspect = async (tx: TransactionSession) => {
					const [visibility] = await tx.execute<{ active: boolean }>({
						text: "SELECT row_security_active('api_tokens') AS active",
						params: [],
					});

					assert.equal(visibility?.active, profile.tenancy === 'rls');

					const rows = await tx.execute<{ id: number; name: string }>({
						text: 'SELECT id, name FROM api_tokens WHERE user_id = $1 AND name IN ($2, $3) ORDER BY id',
						params: [userId, selectedName, siblingName],
					});

					return [...rows];
				};

				return profile.tenancy === 'rls'
					? policy.run(database, { kind: 'identifier', identifier: userId }, inspect)
					: database.transaction(inspect);
			});
		}

		const issued = await tokenRows();

		assert.deepEqual(
			issued.map(({ name }) => name),
			[selectedName, siblingName],
		);

		async function readIdentity(headers: Record<string, string>, expected: number, label: string) {
			const result = await status(
				await journeyFetch(origin + protectedPath, {
					headers: { accept: 'application/json', ...headers },
					redirect: 'manual',
				}),
				expected,
				label,
			);

			if (expected === 200) {
				assert.equal(JSON.parse(result).email, email);
			}
		}

		const bearer = { authorization: `Bearer ${selected}` };

		const mixed = { ...bearer, ...(cookieAuth ? { cookie: oldCookie } : {}) };

		await readIdentity(bearer, 200, 'target bearer authenticates before logout');
		const logout = await journeyFetch(`${origin}/api/v1/auth/logout`, {
			method: 'POST',
			headers: { ...mixed, 'content-type': 'application/json', accept: 'application/json' },
			body: '{}',
			redirect: 'manual',
		});

		assert.deepEqual(JSON.parse(await status(logout, 200, 'bearer logout')), { ok: true });
		assert.deepEqual(logout.headers.getSetCookie(), [], 'Bearer logout preserves browser cookies.');
		assert.deepEqual(
			await tokenRows(),
			issued.filter(({ name }) => name === siblingName),
			'Logout deletes only the authenticated bearer token row.',
		);
		await readIdentity(bearer, 401, 'deleted bearer credential cannot authenticate');

		if (cookieAuth) {
			await readIdentity(mixed, 401, 'revoked bearer rejects a request carrying a valid session');
			await readIdentity(
				{ cookie: oldCookie },
				200,
				'incidental browser session still authenticates',
			);

			const guest = await guestCredentials();

			const separateLogin = await journeyFetch(`${origin}/api/v1/auth/login`, {
				method: 'POST',
				headers: guest.headers,
				body: JSON.stringify({ email, password }),
				redirect: 'manual',
			});

			await status(separateLogin, 200, 'issue separately revocable browser session');
			const separateSession = mergeCookies(separateLogin, guest.cookie);

			await readIdentity(
				{ cookie: separateSession },
				200,
				'separate browser session authenticates',
			);
			await status(
				await request('/api/v1/auth/logout', {}, false, separateSession),
				200,
				'logout with browser session only',
			);
			await readIdentity(
				{ cookie: separateSession },
				401,
				'signed-out session cannot authenticate',
			);
			assert.deepEqual(
				await tokenRows(),
				issued.filter(({ name }) => name === siblingName),
			);
		}

		await readIdentity(
			{ authorization: `Bearer ${sibling}` },
			200,
			'independent bearer still authenticates',
		);
		await protectedStatus(200);
	}

	// A separate guest can request/reset while the original credential is still live.
	cookie = csrf.cookie;
	const priorResetMail = await inboxIds();

	await status(
		await request(browser ? '/forgot-password' : '/api/v1/auth/forgot-password', { email }),
		browser ? 302 : 200,
		'forgot password SMTP',
	);
	const reset = await mailLink('Reset your password', email, priorResetMail);

	if (browser) {
		await status(await request(reset), 200, 'reset form');
	}

	if (!browser) {
		await status(
			await journeyFetch(origin + reset, {
				method: 'POST',
				redirect: 'manual',
				signal: AbortSignal.timeout(10000),
				headers: {
					...requestProof(cookie).headers,
					accept: 'application/json',
					'content-type': 'application/json',
				},
				body: '{',
			}),
			400,
			'malformed reset JSON is a client error without consuming proof',
		);
		// Four supplementary characters occupy eight UTF-16 units. The other
		// input passes the character minimum but exceeds the UTF-8 byte budget.
		const invalidPassword = await status(
			await request(reset, { password: resetRace ? 'é'.repeat(129) : '📦'.repeat(4) }),
			422,
			'invalid reset password does not consume proof',
		);

		assert.deepEqual(JSON.parse(invalidPassword), {
			error: resetRace ? 'Use a shorter password.' : 'Use at least 8 characters.',
			code: 'validation_failed',
		});
	}

	await status(
		await request(reset, { password: replacement, email }),
		browser ? 302 : 200,
		'password reset',
	);
	await protectedStatus(401);
	assert.match(
		await status(await request(reset, { password, email }), 403, 'reset replay denied'),
		/Invalid or expired reset link/,
	);
	const freshLogin = await request(loginPath, { email, password: replacement });

	await status(freshLogin, browser ? 302 : 200, 'replacement password login');
	const replacementHash = (await readUser()).get('password');

	assert.equal(await Bun.password.verify(replacement, replacementHash), true);
	assert.equal(await Bun.password.verify(replacement.trim(), replacementHash), false);
	assert.equal((await readUser()).get('auth_version'), 1);

	if (browser) {
		await status(await request('/account/mfa'), 302, 'MFA setup asks for the password first');
		await status(
			await request('/confirm-password', { password: replacement }),
			302,
			'password confirmation',
		);
		const setup = await status(await request('/account/mfa'), 200, 'MFA setup page');

		const secret = setup.match(/Setup key:.*?<code>([^<]+)<\/code>/)?.[1];

		const setupToken = setup.match(/name="setupToken" value="([^"]+)"/)?.[1];

		assert.ok(secret);
		assert.ok(setupToken);
		const mistyped = await status(
			await request('/account/mfa', { setupToken, code: 'abcdef' }),
			422,
			'mistyped MFA code',
		);

		assert.equal(mistyped.match(/Setup key:.*?<code>([^<]+)<\/code>/)?.[1], secret);
		assert.ok(
			(await status(await request('/account/mfa'), 200, 'MFA setup reload')).includes(secret),
		);
		const beforeEnroll = cookie;

		const enrolled = await status(
			await request('/account/mfa', { setupToken, code: generateTotp(secret) }),
			200,
			'MFA enrollment',
		);

		const recovery = enrolled.match(/<li><code>([^<]+)<\/code><\/li>/)?.[1];

		assert.ok(recovery, 'MFA enrollment must show usable recovery codes once.');
		const fenced = await journeyFetch(`${origin}/api/v1/auth/me`, {
			headers: { cookie: beforeEnroll },
			redirect: 'manual',
		});

		await status(fenced, 401, 'MFA enrollment revokes previous session');
		await status(
			await request(protectedPath, undefined, false),
			200,
			'MFA enrollment supplies a replacement session',
		);
		cookie = csrf.cookie;
		const pending = await request('/login', { email, password: replacement });

		assert.equal(pending.headers.get('location'), '/login/mfa');
		await status(pending, 302, 'MFA challenge required');
		await status(
			await request('/login/mfa', {
				code: generateTotp(secret, Math.floor(Date.now() / 30_000) + 1),
			}),
			302,
			'TOTP completes login',
		);
		await status(
			await request('/api/v1/auth/me', undefined, false),
			200,
			'MFA session authenticates',
		);
		await status(await request('/logout', {}), 302, 'logout');
		cookie = csrf.cookie;
		await status(
			await request('/login', { email, password: replacement }),
			302,
			'recovery login pending',
		);
		await status(
			await request('/login/mfa', { code: recovery }),
			302,
			'recovery code completes login',
		);
		await status(await request('/logout', {}), 302, 'recovery logout');
		cookie = csrf.cookie;
		await status(
			await request('/login', { email, password: replacement }),
			302,
			'replay login pending',
		);
		await status(await request('/login/mfa', { code: recovery }), 422, 'recovery replay rejected');
		await status(
			await request('/api/v1/auth/me', undefined, false),
			401,
			'replayed recovery cannot authenticate',
		);
	}

	if (cookieAuth && !browser) {
		await status(
			await journeyFetch(`${origin}/api/v1/auth/mfa`, {
				method: 'POST',
				redirect: 'manual',
				signal: AbortSignal.timeout(10000),
				headers: {
					...requestProof(cookie).headers,
					accept: 'text/html',
					'content-type': 'application/json',
				},
				body: JSON.stringify({ setupToken: 'invalid', code: '000000' }),
			}),
			423,
			'explicit API confirmation stays JSON for an HTML Accept header',
		);
		await status(
			await request('/api/v1/auth/mfa', { setupToken: 'invalid', code: '000000' }),
			423,
			'MFA requires password confirmation',
		);
		await status(
			await request('/api/v1/auth/confirm-password', { password: 'wrong' }),
			422,
			'wrong confirmation password',
		);
		await status(
			await request('/api/v1/auth/confirm-password', { password: replacement }),
			200,
			'JSON password confirmation',
		);
		const setup = JSON.parse(
			await status(await request('/api/v1/auth/mfa'), 200, 'JSON MFA setup'),
		) as { secret: string; otpauth: string; setupToken: string };

		assert.ok(setup.secret);
		assert.ok(setup.otpauth.startsWith('otpauth://totp/'));
		assert.ok(setup.setupToken);
		await status(
			await request('/api/v1/auth/mfa', {
				setupToken: setup.setupToken,
				code: 'invalid',
			}),
			422,
			'invalid TOTP rejected',
		);
		await status(
			await request('/api/v1/auth/mfa', { setupToken: '!!!!', code: '123456' }),
			422,
			'malformed MFA setup token rejected',
		);
		const beforeEnroll = cookie;

		const enrolled = JSON.parse(
			await status(
				await request('/api/v1/auth/mfa', {
					setupToken: setup.setupToken,
					code: generateTotp(setup.secret),
				}),
				200,
				'JSON MFA enrollment',
			),
		) as { recoveryCodes: string[] };

		const recovery = enrolled.recoveryCodes[0];

		assert.ok(recovery);
		assert.equal((await readUser()).get('auth_version'), 2);
		await status(
			await request(protectedPath, undefined, false, beforeEnroll),
			401,
			'JSON MFA revokes session',
		);
		await status(await request(protectedPath), 200, 'JSON MFA supplies a replacement session');
		cookie = csrf.cookie;
		const challenge = JSON.parse(
			await status(
				await request(loginPath, { email, password: replacement }),
				401,
				'JSON MFA challenge',
			),
		) as { code: string };

		assert.equal(challenge.code, 'mfa_required');
		await status(
			await request(loginPath, {
				email,
				password: replacement,
				mfa_code: generateTotp(setup.secret, Math.floor(Date.now() / 30_000) + 1),
			}),
			200,
			'JSON TOTP login',
		);
		await status(await request(protectedPath), 200, 'JSON MFA authenticated');
		await status(
			await request('/api/v1/auth/mfa', {
				setupToken: setup.setupToken,
				code: generateTotp(setup.secret),
			}),
			423,
			'prior epoch confirmation cannot authorize re-enrollment',
		);
		await status(await request('/api/v1/auth/logout', {}), 200, 'JSON logout');
		cookie = csrf.cookie;
		await status(
			await request(loginPath, { email, password: replacement, mfa_code: recovery }),
			200,
			'JSON recovery login',
		);
		await status(await request('/api/v1/auth/logout', {}), 200, 'JSON recovery logout');
		cookie = csrf.cookie;
		await status(
			await request(loginPath, { email, password: replacement, mfa_code: recovery }),
			422,
			'JSON recovery replay denied',
		);
		await status(await request(protectedPath), 401, 'recovery replay has no session');
	}

	if (resetRace) {
		// Two independent guest clients submit one genuinely mailed proof. Keep
		// the original sequential reset/replay and MFA journey above intact.
		const before = await readUser();

		const beforeVersion = before.get('auth_version');

		const beforeMfa = before.get('mfa_secret');

		const beforeMfaEnabled = before.get('mfa_enabled');

		const beforeRecovery = before.get('mfa_recovery_codes');

		cookie = csrf.cookie;
		const unknownEmail = `absent-${crypto.randomUUID()}@example.test`;

		const forgotPath = browser ? '/forgot-password' : '/api/v1/auth/forgot-password';

		const priorCompetingMail = await inboxIds();

		const unknownResponse = await status(
			await request(forgotPath, { email: unknownEmail }),
			browser ? 302 : 200,
			'unknown account reset remains neutral',
		);

		assert.deepEqual(await deliveredTo(unknownEmail, 0), []);
		assert.equal(
			await withModels((User, _tokens) => User.where(userPredicate(unknownEmail)).count()),
			0,
		);
		const knownResponse = await status(
			await request(forgotPath, { email }),
			browser ? 302 : 200,
			'new reset intent for competing clients',
		);

		if (!browser) {
			assert.deepEqual(JSON.parse(unknownResponse), JSON.parse(knownResponse));
		}

		const competingReset = await mailLink('Reset your password', email, priorCompetingMail);

		assert.notEqual(competingReset, reset, 'Each issuance must carry a new proof.');
		const pendingResetProofs = () =>
			withModels((_users, AuthOneTimeToken) =>
				AuthOneTimeToken.where({
					user_id: registered.get('id'),
					purpose: 'password_reset',
				})
					.whereNull('consumed_at')
					.count(),
			);

		assert.equal(await pendingResetProofs(), 1);
		// Public transactional publication runs AFTER the actual UPDATE. A separate
		// fault owner avoids requiring unrelated baseline writes to be transactional.
		await closeApplication();
		assert.deepEqual(await deliveredTo(unknownEmail, 0), []);
		const resetFailure = new Error('injected post-update reset persistence failure');

		const ResetFault =
			createServiceToken<TransactionalModelListener<UserFields, 'id'>>('journey.reset-fault');

		let rejectedWrites = 0;

		await bootApplication(
			[
				valueService(ResetFault, async ({ session, row }) => {
					assert.equal(row.id, registered.get('id'));
					const written = await session.model(User).where(userPredicate(email)).first();

					assert.ok(written);
					assert.equal(
						await Bun.password.verify('Rejected!Password789', written.get('password')),
						true,
					);
					rejectedWrites++;
					throw resetFailure;
				}),
			],
			[modelEffects(User, [{ action: 'updated', transactional: ResetFault }])],
		);
		await status(
			await request(competingReset, { password: 'Rejected!Password789', email }),
			500,
			'post-update reset failure must roll back proof consumption',
		);
		assert.equal(rejectedWrites, 1, 'The real reset UPDATE must reach transactional publication.');
		const rolledBack = await readUser();

		assert.equal(rolledBack.get('password'), before.get('password'));
		assert.equal(rolledBack.get('auth_version'), beforeVersion);
		assert.equal(rolledBack.get('mfa_secret'), beforeMfa);
		assert.equal(rolledBack.get('mfa_enabled'), beforeMfaEnabled);
		assert.deepEqual(rolledBack.get('mfa_recovery_codes'), beforeRecovery);
		assert.equal(await pendingResetProofs(), 1, 'A rejected write must leave its proof usable.');
		await closeApplication();
		await bootApplication();
		const guests = await all([guestCredentials(), guestCredentials()]);

		const passwords = ['Competing!PasswordLeft123', 'Competing!PasswordRight456'];

		const responses = await all(
			guests.map((guest, index) => {
				const password = passwords[index];

				assert.ok(password);

				return journeyFetch(origin + competingReset, {
					method: 'POST',
					redirect: 'manual',
					signal: AbortSignal.timeout(10000),
					headers: {
						...guest.headers,
						accept: browser ? 'text/html' : 'application/json',
						'content-type': browser ? 'application/x-www-form-urlencoded' : 'application/json',
					},
					body: browser
						? new URLSearchParams({ _token: guest.token, password, email })
						: JSON.stringify({ password, email }),
				});
			}),
		);

		const successStatus = browser ? 302 : 200;

		const rejectedStatus = 403;

		assert.deepEqual(
			responses.map((response) => response.status).sort(),
			[successStatus, rejectedStatus].sort(),
			'Exactly one client may consume a reset proof.',
		);
		for (const response of responses) {
			const body = await status(response, response.status, 'competing reset response');

			if (response.status === rejectedStatus) {
				assert.match(body, /Invalid or expired reset link/);
			} else if (browser) {
				assert.equal(response.headers.get('location'), '/login');
			}
		}

		const winner = responses.findIndex((response) => response.status === successStatus);

		const persisted = await readUser();

		for (const [index, password] of passwords.entries()) {
			assert.equal(
				await Bun.password.verify(password, persisted.get('password')),
				index === winner,
				'Only the successful HTTP result may determine the persisted password.',
			);
		}

		assert.equal(
			persisted.get('auth_version'),
			beforeVersion + 1,
			'One proof advances revocation exactly once.',
		);
		assert.equal(
			persisted.get('mfa_secret'),
			beforeMfa,
			'Password reset must preserve MFA enrollment.',
		);
		assert.deepEqual(persisted.get('mfa_recovery_codes'), beforeRecovery);
		assert.equal(persisted.get('mfa_enabled'), beforeMfaEnabled);
		assert.equal(
			await withModels((_users, AuthOneTimeToken) =>
				AuthOneTimeToken.where({
					user_id: registered.get('id'),
					purpose: 'password_reset',
				})
					.whereNull('consumed_at')
					.count(),
			),
			0,
		);
		await protectedStatus(401);
		cookie = csrf.cookie;
		await status(
			await request(competingReset, { password: replacement, email }),
			rejectedStatus,
			'neither competing client leaves a reusable reset proof',
		);
		assert.equal((await readUser()).get('auth_version'), beforeVersion + 1);
		console.log(
			`PASS ${profile.name}: concurrent reset has one winner, neutral unknown account, persisted password/epoch/proof and MFA preservation`,
		);
	}

	cookie = csrf.cookie;
	const raceEmail = `concurrent-${crypto.randomUUID()}@example.test`;

	const signup = async () => {
		const started = performance.now();

		const response = await request(register, {
			name: 'Concurrent Signup',
			email: raceEmail,
			password,
		});

		return { response, elapsedMs: Math.round(performance.now() - started) };
	};

	const raced = await all([signup(), signup()]);

	const accounts = await withModels((User) => User.where(userPredicate(raceEmail)).count());

	const messages = await deliveredTo(raceEmail, 2);

	for (const { response, elapsedMs } of raced) {
		await status(
			response,
			browser ? 302 : 201,
			`concurrent signup remains neutral (${elapsedMs}ms, ${accounts} users, mail: ${messages.join(', ')})`,
		);
	}

	assert.equal(accounts, 1);
	assert.deepEqual(messages, signedUpTwice, 'Only the winning signup sends verification.');
	// Public transactional publication runs AFTER INSERT/readback, before mail.
	cookie = csrf.cookie;
	const faultEmail = `rollback-${crypto.randomUUID()}@example.test`;

	await closeApplication();
	const tokenFailure = new Error('injected post-insert token persistence failure');

	const TokenFault =
		createServiceToken<TransactionalModelListener<TokenFields, 'id'>>('journey.token-fault');

	let tokenInsertions = 0;

	let failedTokenId: number | undefined;

	await bootApplication(
		[
			valueService(TokenFault, async ({ session, row }) => {
				const written = await session
					.model(AuthOneTimeToken)
					.where({ id: row.id, user_id: row.user_id })
					.first();

				assert.ok(written, 'Fault follows a physical token INSERT.');
				const user = await session
					.model(User)
					.where({ ...userPredicate(faultEmail), id: row.user_id })
					.first();

				assert.ok(user, 'Inserted proof belongs to the signup in this child.');
				failedTokenId = row.id;
				tokenInsertions++;
				throw tokenFailure;
			}),
		],
		[modelEffects(AuthOneTimeToken, [{ action: 'created', transactional: TokenFault }])],
	);
	await status(
		await request(register, { name: 'Rollback User', email: faultEmail, password }),
		500,
		'injected post-insert token failure',
	);
	assert.equal(tokenInsertions, 1);
	assert.ok(failedTokenId !== undefined);
	assert.equal(
		await withModels((_users, tokens) => tokens.where({ id: failedTokenId }).count()),
		0,
		'Physical token INSERT must roll back.',
	);
	assert.equal(
		await withModels((User, _tokens) => User.where(userPredicate(faultEmail)).count()),
		0,
		'Signup account and token intent must roll back together.',
	);
	// A stopped application has sent all the mail that it accepted.
	await closeApplication();
	assert.deepEqual(await deliveredTo(faultEmail, 0), [], 'Rolled-back signup must not send mail.');
	await bootApplication();
	await status(
		await request(register, { name: 'Rollback User', email: faultEmail, password }),
		browser ? 302 : 201,
		'retry after rolled-back signup',
	);
	assert.deepEqual(await deliveredTo(faultEmail, 1), [verification]);

	async function verifyAccountMailOutage() {
		// The account created by the rollback retry is unverified and can authenticate.
		const loginBody = await status(
			await request('/api/v1/auth/login', { email: faultEmail, password }, false),
			200,
			'sign in during SMTP outage',
		);

		const bearer = cookieAuth ? undefined : (JSON.parse(loginBody) as { token: string }).token;

		const resend = await request(
			browser ? '/email/verification-notification' : '/api/v1/auth/verification-notification',
			{},
			browser,
			cookie,
			bearer,
		);

		const refusal = await status(resend, 503, 'explicit resend reports the mail outage');

		assert.ok(refusal.includes('Mail delivery is unavailable.'));
		assert.doesNotMatch(refusal, /DATABASE_POST_COMMIT_FAILED|SMTP_CONNECTION_FAILED|ECONNREFUSED/);
		const changed = `changed-${crypto.randomUUID()}@example.test`;

		const change = await request(
			'/api/v1/auth/email',
			{ email: changed, current_password: password },
			false,
			cookie,
			bearer,
			'PATCH',
		);

		assert.deepEqual(
			JSON.parse(await status(change, 200, 'address change requested during SMTP outage')),
			{ ok: true },
		);
		await status(
			await request('/api/v1/auth/me', undefined, false, cookie, bearer),
			200,
			'an address change that waits for its link keeps the credentials',
		);
		await withModels(async (User) => {
			assert.equal(await User.where(userPredicate(changed)).count(), 0);
			assert.equal(await User.where(userPredicate(faultEmail)).count(), 1);
		});
		cookie = csrf.cookie;
	}

	async function verifyRegistrationMailRecovery() {
		const outageEmail = `smtp-outage-${crypto.randomUUID()}@example.test`;

		cookie = csrf.cookie;
		docker(['stop', '--time', '1', container]);
		try {
			await verifyAccountMailOutage();
			const outage = await request(register, {
				name: 'SMTP Recovery',
				email: outageEmail,
				password,
			});

			const body = await status(
				outage,
				browser ? 302 : 201,
				'neutral registration during SMTP outage',
			);

			if (browser) {
				assert.equal(outage.headers.get('location'), '/login');
			} else {
				assert.deepEqual(JSON.parse(body), { ok: true });
			}

			await withModels(async (User) => {
				const query = User.where(userPredicate(outageEmail));

				assert.equal(await query.count(), 1, 'Committed account survives external SMTP failure.');
				const user = await query.first();

				assert.ok(user);
				assert.equal(user.get('email_verified_at'), null);
			});
		} catch (error) {
			const errors = [error];

			try {
				docker(['start', container]);
			} catch (cleanupError) {
				errors.push(cleanupError);
			}
			throwFailures(errors, 'SMTP outage witness and restart failed.');
		}
		docker(['start', container]);
		let recovered = false;

		for (let n = 0; n < 100; n++) {
			try {
				recovered = (await journeyFetch(`${mailApi}/readyz`)).ok;
			} catch {}

			if (recovered) {
				break;
			}

			await Bun.sleep(50);
		}

		assert.ok(recovered);
		assert.deepEqual(await deliveredTo(outageEmail, 0), []);
		const recoveryLogin = await status(
			await request(loginPath, { email: outageEmail, password }),
			browser ? 302 : 200,
			'unverified owner can sign in to recover mail',
		);

		let recoveryToken: string | undefined;

		if (!cookieAuth) {
			recoveryToken = (JSON.parse(recoveryLogin) as { token: string }).token;
			assert.ok(recoveryToken);
		}

		await status(
			await request(
				browser ? '/email/verification-notification' : '/api/v1/auth/verification-notification',
				{},
				browser,
				cookie,
				recoveryToken,
			),
			browser ? 302 : 200,
			'verification resend after SMTP recovery',
		);
		assert.deepEqual(await deliveredTo(outageEmail, 1), [verification]);

		if (!browser) {
			await status(
				await request('/api/v1/auth/mfa', undefined, false, cookie, recoveryToken),
				403,
				'unverified owner cannot enroll MFA',
			);
			await status(
				await request('/api/v1/auth/confirm-password', { password }, false, cookie, recoveryToken),
				403,
				'unverified owner cannot confirm password',
			);
			cookie = csrf.cookie;
			await status(
				await request('/api/v1/auth/verification-notification', {}),
				401,
				'guest cannot resend verification',
			);
		}
	}

	await verifyRegistrationMailRecovery();
	completedMessage = `PASS ${profile.name}: signup / SMTP verification / tamper / replay / login / SMTP reset / revocation / replacement login / MFA where supported / atomic signup retry`;
} catch (error) {
	failures.push(error);
} finally {
	try {
		await cleanup();
	} catch (error) {
		failures.push(error);
	}
	supervisor.release();
}
throwFailures(failures, 'SMTP journey and owned cleanup failed.');
assert.ok(completedMessage);
console.log(completedMessage);
