/** A stop that begins while a request runs: the mail that request asks for still goes out. */
import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { createFrameworkSchemaMigration } from '#core/database/migrations/runner';
import { defineModel } from '#core/database/modelAuthoring';
import type { MailMessage } from '#core/mail/mailer';

import type { BootstrappedAppFor } from '../../src/bootstrap/application/boot';
import { createAccountSchemaMigration } from '../../src/bootstrap/auth/accountSchema';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { userFields } from '../helpers/accountFlowFixture';
import { withAdminConnection } from '../helpers/adminConnection';
import { defineTestApplication } from '../helpers/definedApplication';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { isolatedConnection } from '../helpers/isolatedPostgres';

const EMAIL = 'new@example.test';

const { tenant_id: _workspace, ...fields } = userFields;

/** An account of an application without workspaces. */
class User extends defineModel({ table: 'users', fields }) {
	static $fillable = ['name', 'email', 'email_lookup', 'password'] as const;
	static $timestamps = false;
}

/** An application with accounts, served, over a mail server that answers when told to. */
async function serving(
	work: (world: {
		booted: BootstrappedAppFor<'http'>;
		admin: SQL;
		sending: Promise<void>;
		release(): void;
		sent: MailMessage[];
		signals: (AbortSignal | undefined)[];
		log: string[];
		post(path: string, body: string | ReadableStream<Uint8Array>): Promise<Response>;
	}) => Promise<void>,
	settings: Readonly<Record<string, string>> = {},
) {
	const sending = Promise.withResolvers<void>();

	const release = Promise.withResolvers<void>();

	const sent: MailMessage[] = [];

	const signals: (AbortSignal | undefined)[] = [];

	const log: string[] = [];

	const { app, database, environment, cleanup } = await defineTestApplication(
		{
			auth: defineAuth({ model: User, guards: ['session'], registration: true }) as never,
			logging: { sink: { write: (line) => void log.push(line) } },
			mail: () => ({
				async send(message) {
					signals.push(message.signal);
					sending.resolve();
					await release.promise;
					sent.push(message);
				},
			}),
		},
		'account_mail_stop',
	);

	const admin = new SQL({ ...postgresUrlOptions(database.url), max: 2 });

	try {
		await withAdminConnection(isolatedConnection(database), database.url, async (db) => {
			await createFrameworkSchemaMigration('0001_framework', { rls: false }).up(db);
			await createAccountSchemaMigration('0002_accounts', { rls: false }).up(db);
		});

		const booted = await app.boot({
			mode: 'http',
			environment: {
				...environment,
				APP_URL: 'http://127.0.0.1',
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
				TOKEN_HASH_PEPPER: 'test-application-token-pepper-of-sufficient-length',
				...settings,
			},
			server: { port: 0, hostname: '127.0.0.1' },
		});

		try {
			const { url } = booted.server;

			const issued = await fetch(new URL('/api/v1/auth/csrf', url));

			const { token } = (await issued.json()) as { token: string };

			await work({
				booted,
				admin,
				sending: sending.promise,
				release: () => release.resolve(),
				sent,
				signals,
				log,
				post: (path, body) =>
					fetch(new URL(`/api/v1/auth/${path}`, url), {
						method: 'POST',
						headers: {
							cookie: issued.headers
								.getSetCookie()
								.map((cookie) => cookie.split(';')[0])
								.join('; '),
							origin: new URL(url).origin,
							'content-type': 'application/json',
							'x-csrf-token': token,
						},
						body,
					}),
			});
		} finally {
			release.resolve();
			await booted.application.stop();
		}
	} finally {
		await admin.close();
		await cleanup();
	}
}

const account = JSON.stringify({ name: 'New', email: EMAIL, password: 'correct-horse-battery' });

test('a registration that ends while the server stops still sends its mail', () =>
	serving(async ({ booted, admin, sending, release, sent, post }) => {
		const { answer, stopping } = await admin.begin(async (holder) => {
			// The account cannot be written until this transaction ends.
			await holder.unsafe('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');

			const registering = post('register', account);

			for (;;) {
				const [waiting] = await admin.unsafe<{ count: number }[]>(
					"SELECT count(*)::int AS count FROM pg_locks WHERE relation = 'users'::regclass AND NOT granted",
				);

				if (waiting?.count) {
					break;
				}

				await Bun.sleep(5);
			}

			return { answer: registering, stopping: booted.application.stop() };
		});

		expect((await answer).status).toBe(201);
		// The stop cannot end before the mail server has taken the mail and answered.
		expect(await Promise.race([stopping, sending])).toBeUndefined();
		expect(await Promise.race([stopping, Bun.sleep(100)])).toBeUndefined();
		release();
		expect((await stopping).successful).toBe(true);
		expect(sent).toEqual([expect.objectContaining({ to: EMAIL, subject: 'Verify your email' })]);
	}));

test('a password reset asked for while the server stops still sends its mail', () =>
	serving(async ({ booted, sending, release, sent, post }) => {
		const registered = await post('register', account);

		expect(registered.status).toBe(201);
		await sending;
		release();

		// The server has the request, and its body ends only after the stop began.
		const body = new TransformStream<Uint8Array, Uint8Array>();

		const writer = body.writable.getWriter();

		const half = new TextEncoder().encode(`{"email":"${EMAIL}"`);

		const asking = post('forgot-password', body.readable);

		await writer.write(half);

		while (!booted.server.pendingRequests) {
			await Bun.sleep(1);
		}

		const stopping = booted.application.stop();

		await writer.write(new TextEncoder().encode('}'));
		await writer.close();

		expect((await asking).status).toBe(200);
		expect((await stopping).successful).toBe(true);
		expect(sent.map(({ subject }) => subject)).toEqual([
			'Verify your email',
			'Reset your password',
		]);
	}));

test('a mail server that never answers is given up after MAIL_TIMEOUT_MS', () =>
	serving(
		async ({ booted, log, sent, signals, post }) => {
			expect((await post('register', account)).status).toBe(201);
			// The stop waits for the mail, which only the deadline ends.
			expect((await booted.application.stop()).successful).toBe(true);
			expect(sent).toEqual([]);
			// The driver is told to end its send.
			expect(signals.map((signal) => signal?.reason?.name)).toEqual(['TimeoutError']);
			expect(log.find((line) => line.includes('Registration verification mail'))).toContain(
				'"codes":["ETIMEDOUT"]',
			);
		},
		{ MAIL_TIMEOUT_MS: '200' },
	));
