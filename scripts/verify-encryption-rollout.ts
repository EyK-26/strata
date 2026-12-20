/** Rehearse interrupted account rotation behind an actual PostgreSQL writer fence. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { resolveFieldEncryptionKeyring } from '@getstrata/core/crypto/fieldEncryption';
import { generateTotp } from '@getstrata/core/security/totp';
import { SQL } from 'bun';

import {
	availablePort,
	createChildSupervisor,
	type ObservedChild,
	throwFailures,
} from '../tests/helpers/childSupervisor';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import { jsonCsrfHeaders, mergeCookies } from '../tests/helpers/jsonCsrf';

for (const raw of [
	process.env.MIGRATION_DATABASE_URL,
	process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL,
]) {
	assert.ok(raw, 'Set local migration and restricted runtime PostgreSQL fixture URLs.');
	assert.ok(['localhost', '127.0.0.1'].includes(new URL(raw).hostname), 'Use loopback PostgreSQL.');
}

const fixture = await createGeneratedSecurityApp(
	'rls',
	[
		'--frontend=api',
		'--auth=cookie',
		'--cache=array',
		'--queue=sync',
		'--mail=log',
		'--no-docker',
		'--no-scim',
		'--no-saml',
		'--no-metrics',
	],
	{ runtimeRole: 'dedicated' },
);

const failures: unknown[] = [];

const supervisor = createChildSupervisor({
	interruption: 'Encryption rollout rehearsal interrupted.',
	failures,
});

const db = new SQL({ url: fixture.migrationUrl, max: 1 });

const runtime = new SQL({ url: fixture.runtimeUrl, max: 1, connectionTimeout: 2 });

const runtimeRole = new URL(fixture.runtimeUrl).username;

let activeRuntimeUrl = fixture.runtimeUrl;

const cli = join(fixture.app, 'node_modules/@getstrata/cli/cli.ts');

const historicalKey = randomBytes(32).toString('hex');

const promotedKey = randomBytes(32).toString('hex');

const lookupKey = randomBytes(32).toString('hex');

const config = (activeKeyId: string, encryptionKeys: Record<string, string>) =>
	JSON.stringify({ version: 2, activeKeyId, encryptionKeys, lookupKey });

const initial = config('previous', { previous: historicalKey });

const retained = { previous: historicalKey, promoted: promotedKey };

const readerFirst = config('previous', retained);

const promoted = config('promoted', retained);

const targetOnly = config('promoted', { promoted: promotedKey });

const syntheticPassword = `RotationFixture!${crypto.randomUUID()}`;

const syntheticMfa = 'JBSWY3DPEHPK3PXP';

const email = (index: number) => `rotation-${index}@example.test`;

const env = {
	PATH: process.env.PATH,
	APP_ENV: 'local',
	APP_NAME: 'Rotation Rehearsal',
	APP_KEY_PREFIX: 'rehearsal_rotation',
	APP_URL: 'http://127.0.0.1:3000',
	OPERATIONS_DATABASE_URL: fixture.operationsUrl,
	MIGRATION_DATABASE_URL: '',
	TENANCY_DRIVER: 'rls',
	FEATURE_FIELD_ENCRYPTION: 'true',
	FEATURE_MFA: 'true',
	FEATURE_SCIM: 'false',
	FEATURE_SAML: 'false',
	CACHE_DRIVER: 'array',
	QUEUE_DRIVER: 'sync',
	MAIL_DRIVER: 'log',
	SESSION_SECRET: randomBytes(32).toString('hex'),
	TOKEN_HASH_PEPPER: randomBytes(32).toString('hex'),
	OTEL_SDK_DISABLED: 'true',
};

let server: ObservedChild | undefined;

function command(name: string, keys: string, options: { migrate?: boolean; exit?: number } = {}) {
	return supervisor.run([process.execPath, cli, name], {
		cwd: fixture.app,
		env: {
			...env,
			DATABASE_URL: activeRuntimeUrl,
			APP_DATABASE_URL: activeRuntimeUrl,
			KMS_ENCRYPTION_KEYRING: keys,
			MIGRATION_DATABASE_URL: options.migrate ? fixture.migrationUrl : '',
		},
		expectCode: options.exit ?? 0,
		failure: 'Rotation fixture command did not finish.',
	});
}

async function stopServer() {
	if (!server) {
		return;
	}

	const child = server;

	const stopped = await supervisor.stop(child, 5000);

	if (stopped.terminal?.status === 'fulfilled') {
		server = undefined;
	}

	throwFailures(stopped.errors, 'Rotation HTTP process cleanup failed.');
	assert.ok(!stopped.forced && stopped.requested, child.output + child.error);
	assert.deepEqual(stopped.terminal, { status: 'fulfilled', value: 0 }, child.output + child.error);
}

async function verifyLogin(keys: string, index: number) {
	assert.equal(server, undefined);
	const port = await availablePort();

	const origin = `http://127.0.0.1:${port}`;

	server = supervisor.observe(
		Bun.spawn([process.execPath, cli, 'start'], {
			cwd: fixture.app,
			env: {
				...env,
				DATABASE_URL: activeRuntimeUrl,
				APP_DATABASE_URL: activeRuntimeUrl,
				APP_URL: origin,
				KMS_ENCRYPTION_KEYRING: keys,
				HOST: '127.0.0.1',
				PORT: String(port),
			},
			stdout: 'pipe',
			stderr: 'pipe',
		}),
	);
	const ready = new RegExp(`^Listening on 127\\.0\\.0\\.1:${port} `, 'm');

	const deadline = performance.now() + 10_000;

	while (!ready.test(server.output + server.error)) {
		supervisor.check();
		assert.ok(
			server.child.exitCode === null && performance.now() < deadline,
			server.output + server.error,
		);
		await Bun.sleep(25);
	}

	const csrf = await jsonCsrfHeaders(origin);

	const login = await supervisor.fetch(`${origin}/api/v1/auth/login`, {
		method: 'POST',
		headers: csrf.headers,
		body: JSON.stringify({
			email: email(index).toUpperCase(),
			password: syntheticPassword,
			mfa_code: generateTotp(syntheticMfa),
		}),
	});

	assert.equal(login.status, 200, await login.text());
	const me = await supervisor.fetch(`${origin}/api/v1/auth/me`, {
		headers: { cookie: mergeCookies(login, csrf.cookie) },
	});

	assert.equal(me.status, 200);
	const identity = await me.json();

	assert.ok(identity && typeof identity === 'object' && 'email' in identity);
	assert.equal(identity.email, email(index));
	await stopServer();
}

function accounts() {
	return db<Array<{ id: number; email: string; email_lookup: string; mfa_secret: string }>>`
		SELECT id, email, email_lookup, mfa_secret FROM users ORDER BY id
	`;
}

try {
	assert.match(runtimeRole, /^q01_[0-9a-f]{18}$/);
	assert.ok(fixture.operationsUrl, 'RLS rotation requires dedicated operations credentials.');
	await command('migrate', initial, { migrate: true });

	const source = resolveFieldEncryptionKeyring({ KMS_ENCRYPTION_KEYRING: initial })?.keyring;

	assert.ok(source);
	const passwordHash = await Bun.password.hash(syntheticPassword);

	const rows = Array.from({ length: 101 }, (_, offset) => {
		const address = email(offset + 1);

		return {
			name: 'Rotation Fixture',
			tenant_id: 1,
			email: source.encrypt(address, 'email'),
			email_lookup: source.lookup(address),
			password: passwordHash,
			mfa_secret: source.encrypt(syntheticMfa, 'mfa'),
			mfa_enabled: true,
			email_verified_at: new Date(),
		};
	});

	await db`INSERT INTO users ${db(rows)}`;
	const before = await accounts();

	const last = before[100];

	assert.equal(before.length, 101);
	assert.ok(last);

	await verifyLogin(initial, 1);
	await verifyLogin(readerFirst, 2);

	const [connection] = await runtime<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;

	assert.ok(connection);
	await db`ALTER ROLE ${db(runtimeRole)} NOLOGIN`;
	// NOLOGIN leaves existing sessions alive. Observe and revoke that writer explicitly.
	const [remaining] = await runtime<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;

	assert.equal(remaining?.pid, connection.pid);
	const [revoked] = await db<Array<{ terminated: boolean }>>`
		SELECT pg_terminate_backend(pid, 2000) AS terminated FROM pg_stat_activity
		WHERE pid = ${connection.pid} AND usename = ${runtimeRole} AND datname = current_database()
	`;

	assert.equal(revoked?.terminated, true);
	await assert.rejects(() => runtime`SELECT 1`);
	const staleWriter = new SQL({ url: fixture.runtimeUrl, max: 1, connectionTimeout: 2 });

	try {
		await assert.rejects(() => staleWriter`SELECT 1`, /not permitted to log in/);
	} finally {
		await staleWriter.close();
	}
	const [sessions] = await db<Array<{ count: number }>>`
		SELECT count(*)::int AS count FROM pg_stat_activity
		WHERE usename = ${runtimeRole} AND datname = current_database()
	`;

	assert.equal(sessions?.count, 0);

	// Command boot still validates a restricted runtime login. Give the maintenance
	// process a new credential for the isolated role while old clients remain blocked.
	const maintenanceUrl = new URL(fixture.runtimeUrl);

	const maintenancePassword = randomBytes(32).toString('hex');

	await db.unsafe(`ALTER ROLE ${runtimeRole} LOGIN PASSWORD '${maintenancePassword}'`);
	maintenanceUrl.password = maintenancePassword;
	activeRuntimeUrl = maintenanceUrl.href;

	const previousCredential = new SQL({ url: fixture.runtimeUrl, max: 1, connectionTimeout: 2 });

	try {
		await assert.rejects(() => previousCredential`SELECT 1`, /password authentication failed/);
	} finally {
		await previousCredential.close();
	}

	// A fault on the final row leaves exactly one committed batch and an incomplete cursor.
	await db`
		CREATE FUNCTION rehearsal_interrupt_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION 'Injected interruption of rotation rehearsal.';
		END;
		$$
	`;
	await db`
		CREATE TRIGGER rehearsal_interrupt_rotation BEFORE UPDATE OF email ON users
		FOR EACH ROW WHEN (OLD.id = 101) EXECUTE FUNCTION rehearsal_interrupt_rotation()
	`;
	const interrupted = await command('encryption:rotate', promoted, { exit: 1 });

	assert.match(interrupted.output, /Account encryption rotation batch failed/);
	const partial = await accounts();

	assert.equal(partial.filter((row) => row.email.startsWith('enc:v2:promoted:')).length, 100);
	assert.deepEqual(partial[100], last);
	assert.deepEqual(
		[...(await db`SELECT cursor_id, completed FROM strata_encryption_rotation`)],
		[{ cursor_id: String(before[99]?.id), completed: false }],
	);
	await db`DROP TRIGGER rehearsal_interrupt_rotation ON users`;
	await db`DROP FUNCTION rehearsal_interrupt_rotation()`;
	const withoutHistory = await command('encryption:rotate', targetOnly, { exit: 1 });

	assert.match(withoutHistory.output, /Account encryption rotation batch failed/);
	assert.deepEqual(await accounts(), partial);
	const completed = await command('encryption:rotate', promoted);

	assert.match(completed.output, /1 user\(s\) rewritten, audit passed/);
	const after = await accounts();

	assert.deepEqual(after.slice(0, 100), partial.slice(0, 100));
	assert.deepEqual(
		after.map(({ email_lookup }) => email_lookup),
		before.map(({ email_lookup }) => email_lookup),
	);
	assert.ok(
		after.every(
			({ email, mfa_secret }) =>
				email.startsWith('enc:v2:promoted:') && mfa_secret.startsWith('enc:v2:promoted:'),
		),
	);
	assert.match(
		(await command('encryption:rotate', targetOnly)).output,
		/0 user\(s\) rewritten, audit passed/,
	);

	// Roll back the active writer selection while retaining the already-written key.
	await verifyLogin(readerFirst, 3);
	await verifyLogin(targetOnly, 101);
	assert.deepEqual(await accounts(), after);
	console.log(
		'PostgreSQL writer fence, interrupted rotation (100 + 1), historical-key dependency, fresh audit, rollback and MFA logins verified.',
	);
} catch (error) {
	failures.push(error);
} finally {
	for (const cleanup of [stopServer, () => runtime.close(), () => db.close(), fixture.close]) {
		try {
			await cleanup();
		} catch (error) {
			failures.push(error);
		}
	}

	supervisor.release();
}

throwFailures(failures, 'Encryption rollout rehearsal and cleanup failed.');
