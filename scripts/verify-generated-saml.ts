/** Installed-package SAML ACS + SQL replay acceptance; signed IdP fixtures are independent. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { enterpriseIdentityBinding } from '@getstrata/bootstrap/auth/accounts';
import type { ExecutionPersistence, SelectedSession } from '@getstrata/core/contracts/persistence';
import type { Model } from '@getstrata/core/database/model';

import { availablePort, throwFailures } from '../tests/helpers/childSupervisor.ts';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp.ts';
import { mergeCookies } from '../tests/helpers/jsonCsrf.ts';
import { createSignedSamlResponse, samlFixtureRequestId } from '../tests/helpers/samlFixture.ts';

const tenancy = process.argv[2];

assert.ok(tenancy === 'rls');
const material = await createSignedSamlResponse();

const fixture = await createGeneratedSecurityApp(tenancy);

const prefix = `saml_${crypto.randomUUID().replaceAll('-', '')}`;

const audience = 'https://q01-sp.example.test/metadata';

const issuer = 'https://idp.example.test/metadata';

const cwd = process.cwd();

let stop: (() => Promise<void>) | undefined;

let stopReadback: (() => Promise<void>) | undefined;

const failures: unknown[] = [];

try {
	const port = await availablePort();

	const origin = `http://127.0.0.1:${port}`;

	const destination = `${origin}/auth/saml/acs`;

	Object.assign(process.env, {
		DATABASE_URL: fixture.runtimeUrl,
		APP_DATABASE_URL: fixture.runtimeUrl,
		OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
		MIGRATION_DATABASE_URL: fixture.migrationUrl,
		APP_ENV: 'local',
		APP_DEBUG: 'false',
		APP_NAME: 'Q01 SAML',
		APP_KEY_PREFIX: prefix,
		APP_URL: origin,
		SAML_ACS_URL: destination,
		FRONTEND_MODE: 'react',
		TENANCY_DRIVER: tenancy,
		AUTH_DEV_HEADERS: 'false',
		SESSION_SECRET: 'q01-saml-fixture-session-secret-at-least-32',
		TOKEN_HASH_PEPPER: 'q01-saml-pepper',
		FEATURE_FIELD_ENCRYPTION: 'true',
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			version: 2,
			activeKeyId: 'fixture',
			encryptionKeys: { fixture: Buffer.alloc(32, 17).toString('base64') },
			lookupKey: Buffer.alloc(32, 241).toString('hex'),
		}),
		FEATURE_OAUTH: 'false',
		FEATURE_SAML: 'true',
		FEATURE_SCIM: 'false',
		FEATURE_MFA: 'true',
		FEATURE_REGISTRATION: 'true',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		MAIL_DRIVER: 'log',
		OAUTH_STATE_SECRET: 'q01-saml-fixture-state-secret-at-least-32',
		SAML_IDP_SSO_URL: 'https://idp.example.test/sso',
		SAML_IDP_CERT: material.cert,
		SAML_SP_ENTITY_ID: audience,
		SAML_IDP_ISSUER: issuer,
		SAML_WANT_RESPONSE_SIGNED: 'true',
		ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS: '900',
	});
	delete process.env.STRATA_SCHEMA;
	process.chdir(fixture.app);
	const migration = Bun.spawn(
		[
			process.execPath,
			join(fixture.app, 'node_modules/@getstrata/cli/cli.ts'),
			'migrate',
			'--seed',
		],
		{
			cwd: fixture.app,
			env: {
				...process.env,
			},
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 60000,
			killSignal: 'SIGKILL',
		},
	);

	const migrationResults = await Promise.allSettled([
		migration.exited,
		new Response(migration.stdout).text(),
		new Response(migration.stderr).text(),
	]);

	throwFailures(
		migrationResults.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
		'Migration child exit/output collection failed.',
	);
	const [migrationExit, migrationOut, migrationErr] = migrationResults;

	if (
		migrationExit?.status !== 'fulfilled' ||
		migrationOut?.status !== 'fulfilled' ||
		migrationErr?.status !== 'fulfilled'
	) {
		throw new Error('Migration child channels did not settle successfully.');
	}

	assert.equal(migrationExit.value, 0, `${migrationOut.value}${migrationErr.value}`);
	for (const name of [
		'MIGRATION_DATABASE_URL',
		'RLS_TEST_DATABASE_URL',
		'POSTGRES_PASSWORD',
		'STRATA_APP_PASSWORD',
	]) {
		delete process.env[name];
	}

	const { bootstrapApp } = await import(join(fixture.app, 'src/bootstrap/createApp.ts'));

	async function startServer() {
		await stop?.();
		stop = undefined;
		const server = await bootstrapApp({
			migrate: false,
			mode: 'http',
			server: { port, native: { hostname: '127.0.0.1' } },
		});

		stop = async () =>
			assert.equal(
				(await server.application.stop({ reason: 'SAML acceptance complete' })).successful,
				true,
			);

		return server;
	}

	const boot = await startServer();

	assert.ok(boot.server);
	assert.equal('operations' in boot, false, 'HTTP boot must not expose command operations');
	let invokeReadback = boot.invoke;

	if (tenancy === 'rls') {
		const command = await bootstrapApp({ migrate: false, mode: 'command' });

		stopReadback = async () =>
			assert.equal(
				(await command.application.stop({ reason: 'SAML readback complete' })).successful,
				true,
			);
		assert.ok(command.operations, 'RLS fixture readback requires the operations capability');
		invokeReadback = command.operations;
	}

	const run = <T>(work: (ports: ExecutionPersistence) => Promise<T>) =>
		invokeReadback(
			{ kind: 'command', actor: { kind: 'system', policy: 'fixture.saml-sql-readback' } },
			work,
		);

	const browserCookies = new Map<string, string>();

	const requestIds = new Map<string, string>();

	async function relay() {
		const start = await fetch(`${origin}/auth/saml`, {
			redirect: 'manual',
			signal: AbortSignal.timeout(10000),
		});

		assert.equal(start.status, 302);
		const target = new URL(start.headers.get('location') ?? '');

		assert.equal(target.origin + target.pathname, process.env.SAML_IDP_SSO_URL);
		const request = target.searchParams.get('SAMLRequest');

		assert.ok(request);
		const xml = inflateRawSync(Buffer.from(request, 'base64')).toString();

		assert.ok(xml.includes(audience));
		assert.ok(xml.includes(destination));
		const state = target.searchParams.get('RelayState');

		assert.ok(state);
		const setCookie = start.headers.get('set-cookie') ?? '';

		assert.ok(setCookie.includes('HttpOnly'));
		assert.ok(setCookie.includes('SameSite=None'));
		assert.ok(setCookie.includes('Secure'));
		browserCookies.set(state, mergeCookies(start));
		requestIds.set(state, samlFixtureRequestId(target.href));

		return state;
	}

	const assertion = (state: string, options: Parameters<typeof createSignedSamlResponse>[0] = {}) =>
		createSignedSamlResponse({
			audience,
			destination,
			issuer,
			cert: material.cert,
			privateKey: material.privateKey,
			requestId: requestIds.get(state),
			...options,
		});

	const post = (
		responseB64: string,
		state: string,
		browserCookie = browserCookies.get(state) ?? '',
	) =>
		fetch(destination, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(10000),
			// Simulate the dedicated Secure SameSite=None cookie sent by a browser over HTTPS.
			// This loopback protocol fixture does not send an application session or CSRF token.
			headers: {
				origin: 'https://idp.example.test',
				accept: 'application/json',
				'content-type': 'application/x-www-form-urlencoded',
				cookie: browserCookie,
			},
			body: new URLSearchParams({ SAMLResponse: responseB64, RelayState: state }),
		});

	async function denied(response: Response, status: number, message: string) {
		assert.equal(response.status, status);
		assert.ok(response.headers.get('content-type')?.includes('application/json'));
		assert.deepEqual(await response.json(), { error: message });
		assert.ok(
			!response.headers.getSetCookie().some((value) => value.startsWith(`${prefix}_session=`)),
		);
	}

	const { User } = await import(join(fixture.app, 'src/models/User.ts'));

	const { createFieldEncryptionCodec } = (await import(
		fixture.resolve('@getstrata/core/crypto/fieldEncryption')
	)) as typeof import('@getstrata/core/crypto/fieldEncryption');

	const { accounts } = await import(join(fixture.app, 'src/bootstrap/authDirectory.ts'));

	const accountEmails = accounts.bindEmails(createFieldEncryptionCodec(process.env));

	const binding = enterpriseIdentityBinding(
		1,
		'saml',
		JSON.stringify([issuer, audience, '', '']),
		'sample-persistent-subject',
	);

	await run(async ({ database }) => {
		const [demo] = await database.execute<{ id: number }>({
			text: 'SELECT id FROM users WHERE email_lookup = $1 AND tenant_id = 1',
			params: [accountEmails.emailIdentifier('demo@example.com')],
		});

		assert.ok(demo);
		await database.execute({
			text: 'INSERT INTO auth_external_identities (binding_key, provider_key, workspace_id, user_id) VALUES ($1, $2, 1, $3)',
			params: [binding.bindingKey, binding.providerKey, demo.id],
		});
	});

	const assertionId = `q01_${crypto.randomUUID().replaceAll('-', '')}`;

	const state = await relay();

	const signed = await assertion(state, { email: 'DEMO@EXAMPLE.COM', assertionId });

	await denied(await post(signed.responseB64, state, ''), 403, 'Invalid SAML state.');
	const otherBrowserState = await relay();

	await denied(
		await post(signed.responseB64, state, browserCookies.get(otherBrowserState)),
		403,
		'Invalid SAML state.',
	);
	const login = await post(signed.responseB64, state);

	assert.equal(login.status, 302, await login.text());
	assert.equal(login.headers.get('location'), '/');
	assert.ok(
		login.headers
			.getSetCookie()
			.some(
				(value) => value.startsWith(`${prefix}_session=`) && /; Max-Age=900(?:;|$)/i.test(value),
			),
	);
	const cookie = mergeCookies(login);

	const me = await fetch(`${origin}/api/v1/auth/me`, { headers: { cookie } });

	assert.equal(me.status, 200);
	const user = await me.json();

	assert.ok(user !== null && typeof user === 'object' && 'email' in user && 'id' in user);
	assert.equal(user.email, 'demo@example.com');
	// Prove the injected selected SQL store persisted its replay ID.
	const replayCount = () =>
		run(async ({ database }) => {
			const [row] = await database.execute<{ count: number | string }>({
				text: `SELECT COUNT(*) AS count FROM auth_saml_assertions WHERE assertion_id = ${database.dialect.placeholder(1)}`,
				params: [assertionId],
			});

			return Number(row?.count);
		});

	assert.equal(await replayCount(), 1);
	await denied(await post(signed.responseB64, await relay()), 400, 'Invalid SAML response.');
	assert.equal(await replayCount(), 1);
	await denied(
		await post((await assertion('wrong-state')).responseB64, 'wrong-state'),
		403,
		'Invalid SAML state.',
	);
	for (const options of [
		{ signed: false },
		{ audience: 'https://wrong.example.test' },
		{ issuer: 'https://wrong.example.test' },
		{ destination: `${origin}/wrong-acs` },
		{ destination: `${origin}/wrong-response-destination`, recipient: destination },
		{ recipient: `${origin}/wrong-recipient` },
	]) {
		const state = await relay();

		await denied(
			await post((await assertion(state, options)).responseB64, state),
			400,
			'Invalid SAML response.',
		);
	}

	const otherMaterial = await createSignedSamlResponse();

	const otherIdpState = await relay();

	await denied(
		await post(
			(
				await assertion(otherIdpState, {
					cert: otherMaterial.cert,
					privateKey: otherMaterial.privateKey,
				})
			).responseB64,
			otherIdpState,
		),
		400,
		'Invalid SAML response.',
	);
	const freshState = await relay();

	const fresh = await assertion(freshState, {
		email: 'New.Saml@Example.Test',
		nameId: 'new-persistent-subject',
	});

	const created = await post(fresh.responseB64, freshState);

	assert.equal(created.status, 302);
	const newMe = await fetch(`${origin}/api/v1/auth/me`, {
		headers: { cookie: mergeCookies(created) },
	});

	assert.equal(newMe.status, 200);
	const newUser = await newMe.json();

	assert.ok(
		newUser !== null && typeof newUser === 'object' && 'email' in newUser && 'id' in newUser,
	);
	assert.equal(newUser.email, 'new.saml@example.test');
	assert.notEqual(newUser.id, user.id);
	const userId = user.id;

	assert.equal(typeof userId, 'number');

	if (typeof userId !== 'number') {
		throw new Error('Expected persisted numeric user identifier');
	}

	await run(({ database }) => {
		const work = async (selected: SelectedSession) => {
			const users = selected.model<
				{ id: number; email: string; mfa_enabled: boolean | number },
				'id',
				Model<{ id: number; email: string; mfa_enabled: boolean | number }, 'id'>
			>(User);

			assert.equal(await users.where(accountEmails.emailWhere('new.saml@example.test')).count(), 1);
			const jit = await users.where(accountEmails.emailWhere('new.saml@example.test')).first();

			assert.ok(jit);
			assert.equal(jit.get('id'), newUser.id);
			assert.match(jit.get('email'), /^enc:v2:/, 'JIT provisioning encrypts the email.');
			const persisted = await users.find(userId);

			assert.ok(persisted);
			assert.match(
				persisted.get('email'),
				/^enc:v2:/,
				'The existing account retains its encrypted email.',
			);
			persisted.set('mfa_enabled', true);
			await persisted.save();
		};

		return database.transaction(work);
	});
	const mfaState = await relay();

	const mfa = await post(
		(await assertion(mfaState, { email: 'demo@example.com' })).responseB64,
		mfaState,
	);

	assert.equal(mfa.status, 302);
	assert.equal(mfa.headers.get('location'), '/login/mfa');
	assert.ok(mfa.headers.getSetCookie().some((value) => value.startsWith(`${prefix}_mfa_pending=`)));
	const pending = await fetch(`${origin}/api/v1/auth/me`, {
		headers: { cookie: mergeCookies(mfa) },
	});

	assert.equal(pending.status, 401);
	await pending.text();
	// A flag is exactly true or false: any other spelling stops boot instead of reading as off.
	for (const flag of ['1', 'TRUE']) {
		process.env.FEATURE_SAML = flag;
		await assert.rejects(
			bootstrapApp({ migrate: false, mode: 'http', server: { port: await availablePort() } }),
			{ message: `Invalid environment:\n  FEATURE_SAML="${flag}": expected true or false` },
		);
	}

	{
		process.env.FEATURE_SAML = 'false';
		// An admitted app retains its captured true flag; alternate boots capture the disabled value.
		assert.equal((await fetch(`${origin}/auth/saml`, { redirect: 'manual' })).status, 302);
		const alternatePort = await availablePort();

		const alternateOrigin = `http://127.0.0.1:${alternatePort}`;

		process.env.APP_URL = alternateOrigin;
		process.env.SAML_ACS_URL = `${alternateOrigin}/auth/saml/acs`;
		const disabled = await bootstrapApp({
			migrate: false,
			mode: 'http',
			server: { port: alternatePort, native: { hostname: '127.0.0.1' } },
		});

		const scenarioFailures: unknown[] = [];

		try {
			assert.equal(
				(await fetch(`${alternateOrigin}/auth/saml`, { redirect: 'manual' })).status,
				404,
			);
			assert.equal(
				(
					await fetch(`${alternateOrigin}/auth/saml/acs`, {
						method: 'POST',
						headers: { 'content-type': 'application/x-www-form-urlencoded' },
						body: new URLSearchParams({ SAMLResponse: signed.responseB64, RelayState: state }),
					})
				).status,
				404,
			);
		} catch (error) {
			scenarioFailures.push(error);
		}
		try {
			assert.equal(
				(await disabled.application.stop({ reason: 'SAML disabled scenario' })).successful,
				true,
			);
		} catch (error) {
			scenarioFailures.push(error);
		}
		throwFailures(scenarioFailures, 'Disabled SAML scenario and cleanup failed.');
	}

	const replayProbe = join(fixture.app, 'replay-probe.ts');

	await Bun.write(
		replayProbe,
		`import assert from "node:assert/strict";
import {bootstrapApp} from "./src/bootstrap/createApp.ts";
import {createSqlSamlAssertionReplayStore} from "@getstrata/core/auth/saml/samlServiceProvider";
const app=await bootstrapApp({migrate:false,mode:"command"});
let outcome="consumed";const failures:unknown[]=[];
try {
  console.log("SAML_NATIVE_REPLAY_READY");
  assert.equal((await new Response(Bun.stdin.stream()).text()).trim(),"consume");
  const invoke=process.env.TENANCY_DRIVER==="rls"?app.operations:app.invoke;
  assert.ok(invoke,"RLS replay requires operations");
  try { await invoke({kind:"command",actor:{kind:"system",policy:"fixture.saml-native-replay"}},({database})=>createSqlSamlAssertionReplayStore(database).consume(process.argv[2]!)); }
  catch(error) { if(error instanceof Error && error.message==="SAML assertion replay detected.") outcome="replay"; else throw error; }
} catch(error) {failures.push(error);}
try {assert.equal((await app.application.stop({reason:"native replay process complete"})).successful,true);} catch(error) {failures.push(error);}
if(failures.length===1) throw failures[0];
if(failures.length>1) throw new AggregateError(failures,"Replay process and cleanup failed.");
console.log("SAML_NATIVE_REPLAY_RESULT:"+outcome);
`,
	);
	const replayEnvironment = Object.freeze({ ...process.env });

	function probeReplay(id: string) {
		const child = Bun.spawn([process.execPath, replayProbe, id], {
			cwd: fixture.app,
			env: replayEnvironment,
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 25000,
			killSignal: 'SIGKILL',
		});

		let ready = () => {},
			notReady = (_error: unknown) => {};

		const admitted = new Promise<void>((resolve, reject) => {
			ready = resolve;
			notReady = reject;
		});

		void admitted.catch(() => {});
		const output = (async () => {
			const reader = child.stdout.getReader(),
				decoder = new TextDecoder();

			let stdout = '';

			try {
				while (true) {
					const chunk = await reader.read();

					if (chunk.done) {
						break;
					}

					stdout += decoder.decode(chunk.value, { stream: true });

					if (stdout.includes('SAML_NATIVE_REPLAY_READY')) {
						ready();
					}
				}
			} finally {
				reader.releaseLock();
			}

			return stdout;
		})();

		const stderrOutput = new Response(child.stderr).text();

		void output.catch(notReady);
		void stderrOutput.catch(notReady);
		const outcome = Promise.allSettled([child.exited, output, stderrOutput]).then((results) => {
			const errors = results.flatMap((result) =>
				result.status === 'rejected' ? [result.reason] : [],
			);

			throwFailures(errors, 'Replay child exit/output collection failed.');
			const [exit, stdoutResult, stderrResult] = results;

			assert.equal(exit?.status, 'fulfilled');
			assert.equal(stdoutResult?.status, 'fulfilled');
			assert.equal(stderrResult?.status, 'fulfilled');

			if (
				exit?.status !== 'fulfilled' ||
				stdoutResult?.status !== 'fulfilled' ||
				stderrResult?.status !== 'fulfilled'
			) {
				throw new Error('Replay child channels did not settle successfully.');
			}

			assert.equal(exit.value, 0, stderrResult.value);
			const result = /SAML_NATIVE_REPLAY_RESULT:(consumed|replay)/.exec(stdoutResult.value)?.[1];

			assert.ok(result);

			return result;
		});

		void outcome.catch(notReady);

		return {
			ready: admitted,
			outcome,
			start() {
				child.stdin.write('consume\n');
				child.stdin.end();
			},
			abort() {
				child.kill('SIGKILL');
			},
		};
	}

	async function replayGroup(id: string, count: number) {
		const children: ReturnType<typeof probeReplay>[] = [];

		const errors: unknown[] = [];

		try {
			for (let index = 0; index < count; index++) {
				children.push(probeReplay(id));
			}

			await Promise.all(children.map((child) => child.ready));
			for (const child of children) {
				child.start();
			}
		} catch (error) {
			errors.push(error);
			for (const child of children) {
				try {
					child.abort();
				} catch (abortError) {
					errors.push(abortError);
				}
			}
		}
		const settled = await Promise.allSettled(children.map((child) => child.outcome));

		for (const result of settled) {
			if (result.status === 'rejected' && !errors.includes(result.reason)) {
				errors.push(result.reason);
			}
		}

		throwFailures(errors, 'Replay process failure and complete child settlement.');

		return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
	}

	const racedId = `race_${crypto.randomUUID().replaceAll('-', '')}`;

	assert.deepEqual((await replayGroup(racedId, 2)).sort(), ['consumed', 'replay']);
	assert.deepEqual(await replayGroup(racedId, 1), ['replay']);
	await run(async ({ database }) => {
		const [row] = await database.execute<{ count: number | string }>({
			text: `SELECT COUNT(*) AS count FROM auth_saml_assertions WHERE assertion_id = ${database.dialect.placeholder(1)}`,
			params: [racedId],
		});

		assert.equal(Number(row?.count), 1);
	});

	// Revoke a live session on the same host without changing the IdP, account or signing keys.
	Object.assign(process.env, {
		APP_URL: origin,
		FEATURE_SAML: 'true',
		SAML_ACS_URL: destination,
		ENTERPRISE_SSO_SESSION_REVISION: '2',
	});
	await startServer();
	const revoked = await fetch(`${origin}/api/v1/auth/me`, {
		headers: { cookie: mergeCookies(created) },
	});

	assert.equal(revoked.status, 401);
	await revoked.text();
	const renewedState = await relay();

	const renewed = await post(
		(
			await assertion(renewedState, {
				email: 'new.saml@example.test',
				nameId: 'new-persistent-subject',
			})
		).responseB64,
		renewedState,
	);

	assert.equal(renewed.status, 302);
	const renewedMe = await fetch(`${origin}/api/v1/auth/me`, {
		headers: { cookie: mergeCookies(renewed) },
	});

	assert.equal(renewedMe.status, 200);
	assert.match(await renewedMe.text(), /new\.saml@example\.test/);

	// Entra's assertion-only profile supplies a stable object ID separately from the email NameID.
	const objectId = 'http://schemas.microsoft.com/identity/claims/objectidentifier';

	Object.assign(process.env, {
		SAML_WANT_RESPONSE_SIGNED: 'false',
		SAML_WANT_ASSERTION_SIGNED: 'true',
		SAML_SUBJECT_ATTRIBUTE: objectId,
		ENTERPRISE_SSO_REQUIRED: 'true',
	});
	await startServer();
	const metadata = await fetch(`${origin}/auth/saml/metadata`);

	assert.equal(metadata.status, 200);
	assert.ok((await metadata.text()).includes(destination));
	const signIn = await fetch(`${origin}/login`, { headers: { accept: 'text/html' } });

	assert.equal(signIn.status, 200);
	const html = await signIn.text();

	assert.match(html, /href="\/auth\/saml"/);
	assert.doesNotMatch(html, /name="password"|href="\/auth\/oidc"/);
	const entraState = await relay();

	const entra = await assertion(entraState, {
		signed: 'assertion',
		email: 'entra@example.test',
		emailAttribute: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
		nameId: 'alias@example.test',
		nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
		attributes: { [objectId]: crypto.randomUUID() },
	});

	const entraLogin = await post(entra.responseB64, entraState);

	assert.equal(entraLogin.status, 302, await entraLogin.text());
	const entraMe = await fetch(`${origin}/api/v1/auth/me`, {
		headers: { cookie: mergeCookies(entraLogin) },
	});

	assert.equal(entraMe.status, 200);
	assert.match(await entraMe.text(), /entra@example\.test/);
} catch (error) {
	failures.push(error);
} finally {
	try {
		await stop?.();
	} catch (error) {
		failures.push(error);
	}
	try {
		await stopReadback?.();
	} catch (error) {
		failures.push(error);
	}
	try {
		process.chdir(cwd);
	} catch (error) {
		failures.push(error);
	}
	try {
		await fixture.close();
	} catch (error) {
		failures.push(error);
	}
}

if (failures.length === 1) {
	throw failures[0];
}

if (failures.length > 1) {
	throw new AggregateError(failures, 'SAML acceptance and cleanup failed.');
}

console.log(
	`Packed ${tenancy} SAML passed: signed cross-site ACS, persisted sessions/JIT/SQL replay, MFA, rejected response/state and feature gates.`,
);
