import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { resourceAbilities } from '../src/core/auth/resourceAbilities';
import { postgresUrlOptions } from '../src/core/database/postgresNative';
import { createChildSupervisor, throwFailures } from '../tests/helpers/childSupervisor';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import { csrfCookieValue, mergeCookies } from '../tests/helpers/jsonCsrf';

import { APPLICATION_ENTRY, applicationSpecifier } from './generated-app.ts';

const profiles = [
	{ frontend: 'react', auth: 'cookie' },
	{ frontend: 'api', auth: 'token' },
] as const;

const slugs = ['default', 'branch'] as const;

const widgetPath = '/api/v1/widgets';

const abilities = resourceAbilities('widgets');

const readAbilities = ['widgets:list', 'widgets:view'];

type Workspace = { readonly host: string; readonly email: string; readonly id: number };

type Widget = { readonly id: number; readonly name: string };

type RequestHttp = (path: string, init?: RequestInit) => Promise<Response>;

function replaceOnce(source: string, from: string, to: string): string {
	assert.equal(source.split(from).length, 2, `Expected one fixture source match for ${from}`);

	return source.replace(from, to);
}

async function edit(app: string, file: string, update: (source: string) => string) {
	const path = join(app, file);

	await writeFile(path, update(await readFile(path, 'utf8')));
}

async function registerWidgetResource(app: string) {
	await edit(
		app,
		'src/models/register.ts',
		(source) =>
			`import { SeededNote } from './SeededNote.ts';\n${replaceOnce(source, 'modelDefinitions = Object.freeze([', 'modelDefinitions = Object.freeze([SeededNote, ')}`,
	);
	await writeFile(
		join(app, 'src/policies/WidgetPolicy.ts'),
		`import type { AuthUser } from '@getstrata/core/auth/authContext';
import { Policy } from '@getstrata/core/auth/policy';
import type { Widget } from '../models/Widget.ts';

class WidgetPolicy extends Policy {
  override viewAny(user: AuthUser | null) { return user?.role === 'member'; }
  override create(user: AuthUser | null) { return user?.role === 'member'; }
  override view(user: AuthUser | null) { return user?.role === 'member'; }
  override update(user: AuthUser | null, widget: Widget) {
    return user?.role === 'member' && widget.get('name') !== 'Read only';
  }
  override delete(user: AuthUser | null, widget: Widget) {
    return user?.role === 'member' && widget.get('name') !== 'Read only';
  }
}

export default WidgetPolicy;
`,
	);
}

async function assertRuntimeRls(url: string) {
	const runtime = new SQL(postgresUrlOptions(url));

	try {
		const [role] = await runtime`
			SELECT current_user AS name, rolsuper, rolbypassrls, row_security_active('widgets') AS active
			FROM pg_roles WHERE rolname = current_user`;

		assert.deepEqual(role, {
			name: decodeURIComponent(new URL(url).username),
			rolsuper: false,
			rolbypassrls: false,
			active: true,
		});
		assert.equal(
			(await runtime`SELECT id FROM widgets`).length,
			0,
			'Unscoped runtime cannot see tenant records.',
		);
	} finally {
		await runtime.close();
	}
}

function authenticatedClient(
	origin: string,
	fetch: RequestHttp,
	workspace: Workspace,
	auth: (typeof profiles)[number]['auth'],
) {
	const publicOrigin = new URL(origin);

	publicOrigin.hostname = workspace.host;

	let cookie = '';

	let bearer: string | undefined;

	const send: RequestHttp = (path, init = {}) => {
		const headers = new Headers(init.headers);

		headers.set('host', publicOrigin.host);
		headers.set('origin', publicOrigin.origin);
		headers.set('accept', 'application/json');

		if (init.body) {
			headers.set('content-type', 'application/json');
		}

		if (bearer) {
			headers.set('authorization', `Bearer ${bearer}`);
		}

		if (cookie) {
			headers.set('cookie', cookie);
			const token = csrfCookieValue(cookie);

			assert.ok(token);
			headers.set('x-csrf-token', token);
		}

		return fetch(origin + path, { ...init, headers, redirect: 'manual' });
	};

	const signIn = async (requested = [...abilities, 'profile:read']) => {
		if (auth === 'cookie') {
			const csrf = await expectStatus(send('/api/v1/auth/csrf'), 200);

			cookie = mergeCookies(csrf, cookie);
			const token = csrfCookieValue(cookie);

			assert.ok(token);
			assert.deepEqual(await csrf.json(), { token });
		}

		const response = await expectStatus(
			send('/api/v1/auth/login', {
				method: 'POST',
				body: JSON.stringify({
					email: workspace.email,
					password: 'StrataDemo!ChangeMe',
					...(auth === 'token' ? { token_name: 'widget-verification', abilities: requested } : {}),
				}),
			}),
			200,
		);

		if (auth === 'token') {
			const issued = await response.json();

			assert.ok(
				issued &&
					typeof issued === 'object' &&
					'token' in issued &&
					typeof issued.token === 'string',
			);
			assert.match(issued.token, /^strp_/);
			bearer = issued.token;
			assert.deepEqual(response.headers.getSetCookie(), []);
		} else {
			assert.ok(response.headers.getSetCookie().some((header) => header.includes('_session=')));
			cookie = mergeCookies(response, cookie);
		}
	};

	const useCredentialsOn: RequestHttp = (path, init = {}) => {
		const headers = new Headers(init.headers);

		if (bearer) {
			headers.set('authorization', `Bearer ${bearer}`);
		}

		if (cookie) {
			headers.set('cookie', cookie);
		}

		return fetch(origin + path, { ...init, headers });
	};

	return { send, signIn, useCredentialsOn };
}

async function expectStatus(response: Promise<Response>, status: number): Promise<Response> {
	const result = await response;

	if (result.status !== status) {
		assert.fail(
			`${result.url}: expected ${status}, received ${result.status}: ${await result.text()}`,
		);
	}

	return result;
}

function jsonWrite(method: 'POST' | 'PATCH', payload: object, tag?: string): RequestInit {
	return {
		method,
		body: JSON.stringify(payload),
		...(tag ? { headers: { 'if-match': tag } } : {}),
	};
}

async function loadWidget(send: RequestHttp, widget: Widget) {
	const path = `${widgetPath}/${widget.id}`;

	const response = await expectStatus(send(path), 200);

	assert.equal(response.headers.get('cache-control'), 'private, no-store');
	assert.deepEqual(await response.json(), widget);
	const tag = response.headers.get('etag');

	assert.ok(tag);

	return { path, tag };
}

async function createWidget(send: RequestHttp, name: string, otherId: number) {
	const response = await expectStatus(
		send(widgetPath, jsonWrite('POST', { id: 8_000, name, tenant_id: otherId })),
		201,
	);

	assert.equal(response.headers.get('cache-control'), 'private, no-store');
	const widget = await response.json();

	assert.ok(
		widget && typeof widget === 'object' && 'id' in widget && typeof widget.id === 'number',
	);
	assert.ok(Number.isSafeInteger(widget.id) && widget.id > 0 && widget.id !== 8_000);
	assert.deepEqual(widget, { id: widget.id, name });

	return { id: widget.id, name } satisfies Widget;
}

async function assertPage(send: RequestHttp, page: number, widgets: Widget[], total: number) {
	const response = await expectStatus(send(`${widgetPath}?page=${page}&per_page=1`), 200);

	assert.equal(response.headers.get('cache-control'), 'private, no-store');
	assert.deepEqual(await response.json(), {
		data: widgets,
		meta: { page, per_page: 1, total, last_page: total },
	});
}

async function verifyHttp(
	origin: string,
	fetch: RequestHttp,
	primary: Workspace,
	branch: Workspace,
	auth: (typeof profiles)[number]['auth'],
	runtimeUrl: string,
) {
	const first = authenticatedClient(origin, fetch, primary, auth);

	const second = authenticatedClient(origin, fetch, branch, auth);

	await expectStatus(first.send(widgetPath), 401);
	await first.signIn();
	await second.signIn();

	for (const [client, workspace, slug] of [
		[first, primary, slugs[0]],
		[second, branch, slugs[1]],
	] as const) {
		const me = await expectStatus(client.send('/api/v1/auth/me'), 200);

		const identity = await me.json();

		assert.ok(
			identity && typeof identity === 'object' && 'email' in identity && 'workspace' in identity,
		);
		assert.equal(identity.email, workspace.email);
		assert.deepEqual(identity.workspace, {
			id: workspace.id,
			slug,
			role: 'member',
			effectiveRole: 'member',
		});
	}

	await expectStatus(second.useCredentialsOn(widgetPath), 403);
	await expectStatus(first.send(widgetPath, jsonWrite('POST', { name: '' })), 422);
	const owned = await createWidget(first.send, 'Primary widget', branch.id);

	const isolated = await createWidget(second.send, 'Branch widget', primary.id);

	const readOnly = await createWidget(first.send, 'Read only', branch.id);

	await assertRuntimeRls(runtimeUrl);
	await assertPage(first.send, 1, [owned], 2);
	await assertPage(first.send, 2, [readOnly], 2);
	await assertPage(second.send, 1, [isolated], 1);
	const original = await loadWidget(first.send, owned);

	const foreign = await loadWidget(second.send, isolated);

	await expectStatus(first.send(foreign.path), 404);
	await expectStatus(
		first.send(foreign.path, jsonWrite('PATCH', { name: 'Cross-tenant write' }, foreign.tag)),
		404,
	);
	await expectStatus(
		first.send(foreign.path, { method: 'DELETE', headers: { 'if-match': foreign.tag } }),
		404,
	);
	await expectStatus(second.send(original.path), 404);
	await loadWidget(second.send, isolated);
	const restricted = await loadWidget(first.send, readOnly);

	await expectStatus(
		first.send(restricted.path, jsonWrite('PATCH', { name: 'Forbidden' }, restricted.tag)),
		404,
	);
	await expectStatus(
		first.send(restricted.path, { method: 'DELETE', headers: { 'if-match': restricted.tag } }),
		404,
	);

	if (auth === 'token') {
		const reader = authenticatedClient(origin, fetch, primary, auth);

		await reader.signIn(readAbilities);
		await expectStatus(reader.send(widgetPath), 200);
		await expectStatus(reader.send(widgetPath, jsonWrite('POST', { name: 'Unscoped' })), 403);
	}

	await expectStatus(
		first.send(original.path, { headers: { 'if-none-match': original.tag } }),
		304,
	);
	const changed = { id: owned.id, name: 'Updated widget' };

	const update = await expectStatus(
		first.send(
			original.path,
			jsonWrite('PATCH', { name: changed.name, tenant_id: branch.id }, original.tag),
		),
		200,
	);

	assert.deepEqual(await update.json(), changed);
	await expectStatus(first.send(original.path, jsonWrite('PATCH', { name: changed.name })), 200);
	await expectStatus(
		first.send(original.path, { method: 'DELETE', headers: { 'if-match': original.tag } }),
		412,
	);
	const current = await loadWidget(first.send, changed);

	assert.notEqual(current.tag, original.tag);
	await expectStatus(
		first.send(current.path, { method: 'DELETE', headers: { 'if-match': current.tag } }),
		204,
	);
	await expectStatus(first.send(current.path), 404);
	await assertPage(first.send, 1, [readOnly], 1);
	await assertPage(second.send, 1, [isolated], 1);
}

async function runGeneratedTest(
	fixture: Awaited<ReturnType<typeof createGeneratedSecurityApp>>,
	env: Record<string, string | undefined>,
	run: (args: string[], extra?: Record<string, string>) => Promise<string>,
	file = 'tests/feature/WidgetResource.test.ts',
) {
	assert.ok(fixture.operationsUrl);

	const database = `${new URL(fixture.migrationUrl).pathname.slice(1)}_test`;

	const target = (url: string) => {
		const selected = new URL(url);

		selected.pathname = `/${database}`;

		return selected.href;
	};

	const control = new SQL(postgresUrlOptions(fixture.migrationUrl));

	try {
		await control.unsafe(`CREATE DATABASE ${database}`);

		const testDatabases = {
			...env,
			APP_ENV: 'local',
			TEST_DATABASE_URL: target(fixture.runtimeUrl),
			TEST_MIGRATION_DATABASE_URL: target(fixture.migrationUrl),
			TEST_OPERATIONS_DATABASE_URL: target(fixture.operationsUrl),
		};

		const cli = join(fixture.app, 'node_modules/.bin/strata');

		await run([cli, 'migrate', '--test'], testDatabases);

		const output = await run(['test', file], testDatabases);

		assert.match(output, /\b1 pass\b/, output);
		assert.doesNotMatch(output, /\b[1-9]\d* skip\b/, output);

		const testDatabase = new SQL(postgresUrlOptions(target(fixture.migrationUrl)));

		try {
			const [left] = await testDatabase`
				SELECT (SELECT count(*)::int FROM users) AS users,
					(SELECT count(*)::int FROM widgets) AS widgets`;

			assert.deepEqual(
				left,
				{ users: 0, widgets: 0 },
				'The generated test cleans up after itself.',
			);
		} finally {
			await testDatabase.close();
		}
	} finally {
		try {
			await control.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
		} finally {
			await control.close();
		}
	}
}

async function verifyProfile({ frontend, auth }: (typeof profiles)[number]) {
	const redis = process.env.REDIS_URL;

	assert.ok(redis, 'RLS resource qualification requires REDIS_URL.');
	const fixture = await createGeneratedSecurityApp(
		'rls',
		[
			`--frontend=${frontend}`,
			`--auth=${auth}`,
			'--cache=redis',
			'--queue=sync',
			'--mail=log',
			'--no-scim',
			'--no-metrics',
			'--no-saml',
			'--no-docker',
		],
		{ runtimeRole: 'dedicated' },
	);

	const failures: unknown[] = [];

	const label = `${frontend}-${auth}-rls`;

	const supervisor = createChildSupervisor({
		interruption: `RLS resource qualification interrupted for ${label}.`,
		failures,
	});

	let server: ReturnType<typeof supervisor.observe> | undefined;

	try {
		assert.ok(fixture.operationsUrl);
		const cli = join(fixture.app, 'node_modules/.bin/strata');

		const env = {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			TMPDIR: process.env.TMPDIR,
			APP_ENV: 'local',
			APP_DEBUG: 'false',
			APP_URL: 'http://127.0.0.1:3000',
			APP_KEY_PREFIX: `resource_${crypto.randomUUID()}`,
			DATABASE_URL: fixture.runtimeUrl,
			APP_DATABASE_URL: fixture.runtimeUrl,
			REDIS_URL: redis,
			AUTH_DEV_HEADERS: 'false',
			TENANT_DEV_HEADERS: 'false',
			SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
			TOKEN_HASH_PEPPER: crypto.randomUUID(),
			KMS_ENCRYPTION_KEYRING: JSON.stringify({
				version: 2,
				activeKeyId: 'fixture',
				encryptionKeys: { fixture: randomBytes(32).toString('base64') },
				lookupKey: randomBytes(32).toString('hex'),
			}),
			HOST: '127.0.0.1',
			PORT: '0',
		};

		async function run(args: string[], extra: Record<string, string> = {}) {
			const { output } = await supervisor.run([process.execPath, ...args], {
				cwd: fixture.app,
				env: { ...env, ...extra },
				expectCode: 0,
				exitMessage: (text) => `${label}: ${args.join(' ')}\n${text}`,
				failure: `${label} command did not finish cleanly.`,
			});

			return output;
		}

		await run([cli, 'make:resource', 'Widget', '--crud']);
		// The generated HTTP test runs as generated, before anything else edits the resource.
		await runGeneratedTest(fixture, env, run);
		// Nested under a model that exists: its test posts another parent's id, which is not read.
		await run([cli, 'make:resource', 'Gadget', '--crud', '--parent=Widget']);
		await runGeneratedTest(fixture, env, run, 'tests/feature/GadgetResource.test.ts');
		await run([cli, 'make:model', 'SeededNote', '-mfs', '--primary-key=code', '--key-type=string']);
		await registerWidgetResource(fixture.app);
		// The same test holds once the application opens the policy.
		await runGeneratedTest(fixture, env, run);
		const operations = { OPERATIONS_DATABASE_URL: fixture.operationsUrl };

		await run([cli, 'migrate'], { ...operations, MIGRATION_DATABASE_URL: fixture.migrationUrl });

		assert.match(await run([cli, 'doctor', '--json'], operations), /"ready": true/);
		assert.match(
			await run([cli, 'queue:monitor'], { ...operations, QUEUE_DRIVER: 'redis' }),
			/"transport": "streams"/,
		);
		const workspace = await run([cli, 'workspace:create', slugs[1]], operations);

		const id = Number(/Created workspace branch \(ID (\d+)\)/.exec(workspace)?.[1]);

		assert.ok(Number.isSafeInteger(id) && id > 1, workspace);
		const primary = { id: 1, host: '127.0.0.1', email: 'demo@example.com' };

		const branch = { id, host: 'localhost', email: 'branch@example.com' };

		await edit(fixture.app, APPLICATION_ENTRY, (source) => {
			const singleHost = `    if (!isProductionEnv(environment)) {
      return undefined; // Outside production every guest uses workspace 1.
    }

    const approved = new Map([[new URL(String(environment.APP_URL)).hostname, 1]]);`;

			const twoHosts = `    const approved = new Map([[new URL(String(environment.APP_URL)).hostname, ${primary.id}], [${JSON.stringify(branch.host)}, ${branch.id}]]);`;

			return replaceOnce(
				replaceOnce(source, singleHost, twoHosts),
				'import { isProductionEnv } from "@getstrata/core/runtime/appEnv";\n',
				'',
			);
		});
		await run(['run', 'db:seed:demo'], operations);
		const seed = await readFile(join(fixture.app, 'src/db/seed.ts'), 'utf8');

		await writeFile(
			join(fixture.app, 'src/db/seed-branch.ts'),
			replaceOnce(
				replaceOnce(seed, 'WHERE id = 1', `WHERE id = ${id}`),
				`const email = "${primary.email}";`,
				`const email = "${branch.email}";`,
			),
		);
		await run(['src/db/seed-branch.ts'], operations);
		await run([cli, 'db:seed', 'SeededNote', '--tenant', String(branch.id)], operations);
		await writeFile(
			join(fixture.app, 'src/scoped-fixtures.ts'),
			`import assert from 'node:assert/strict';
import type { TransactionSession } from '@getstrata/core/database/session';
import { DB } from '@getstrata/core/database/model';
import { bootstrapApp } from '${applicationSpecifier('src')}';
import { createSeededNoteFactory } from './db/factories/SeededNoteFactory.ts';
import { SeededNoteSeeder } from './db/seeders/SeededNoteSeeder.ts';
import { SeededNote } from './models/SeededNote.ts';

const app = await bootstrapApp({ migrate: false, mode: 'command' });
try {
  const inWorkspace = <T>(tenantId: number, work: (selected: TransactionSession) => Promise<T>) =>
    app.invoke({ kind: 'command', tenant: { id: tenantId }, actor: { kind: 'system', policy: 'fixture.generated-rls' } },
      ({ database, policy }) => policy.run(database, { kind: 'tenant', tenantId }, work));
  const tenants = [${primary.id}, ${branch.id}];
  await Promise.all(tenants.map((tenantId) => inWorkspace(tenantId, async (selected) => {
    assert.equal(await SeededNote.count(), tenantId === ${branch.id} ? 1 : 0);
    await SeededNoteSeeder(selected);
    await SeededNoteSeeder(selected);
    const made = await createSeededNoteFactory(tenantId).create({ name: 'Workspace ' + tenantId });
    assert.equal(made.get('tenant_id'), tenantId);
    assert.match(made.id, /^[0-9a-f-]{36}$/);
    await DB.transaction(async (tx) => {
      await createSeededNoteFactory(tenantId).create({ name: 'Roll back' });
      assert.equal(await SeededNote.count(), 3);
      tx.requestRollback();
    });
  })));
  await Promise.all(tenants.map((tenantId) => inWorkspace(tenantId, async () => {
    const notes = await SeededNote.all();
    assert.deepEqual(notes.map((note) => note.get('name')).sort(), ['SeededNote example', 'Workspace ' + tenantId]);
    assert.ok(notes.every((note) => note.get('tenant_id') === tenantId));
  })));
} finally {
  const stopped = await app.application.stop();
  assert.ok(stopped.successful);
}
`,
		);
		await run(['run', 'check']);
		await run(['src/scoped-fixtures.ts'], operations);

		server = supervisor.observe(
			Bun.spawn([process.execPath, cli, 'start'], {
				cwd: fixture.app,
				env: { ...env, ...operations },
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
			}),
		);
		let origin: string | undefined;

		const deadline = Date.now() + 30_000;

		while (Date.now() < deadline && server.child.exitCode === null) {
			supervisor.check();
			const address = /^Listening on (127\.0\.0\.1:\d+) \(/m.exec(server.output)?.[1];

			if (address) {
				origin = `http://${address}`;
				break;
			}

			await Bun.sleep(25);
		}

		assert.ok(origin, `Generated server did not start.\n${server.output}\n${server.error}`);
		const ready = await expectStatus(supervisor.fetch(`${origin}/ready`), 200);

		assert.deepEqual(await ready.json(), { status: 'ready' });
		await verifyHttp(origin, supervisor.fetch, primary, branch, auth, fixture.runtimeUrl);
	} catch (error) {
		failures.push(error);
	} finally {
		let mayCloseFixture = true;

		if (server) {
			const stopped = await supervisor.stop(server);

			failures.push(...stopped.errors);
			mayCloseFixture = stopped.terminal?.status === 'fulfilled';

			if (
				stopped.terminal?.status !== 'fulfilled' ||
				stopped.terminal.value !== 0 ||
				stopped.forced
			) {
				failures.push(
					new Error(
						`${label} server did not shut down cleanly.\n${server.output}\n${server.error}`,
					),
				);
			}
		}

		// Preserve an owned database if the HTTP server's termination is unconfirmed.
		if (mayCloseFixture) {
			try {
				await fixture.close();
			} catch (error) {
				failures.push(error);
			}
		}

		supervisor.release();
	}
	throwFailures(failures, `${label} generated resource qualification failed.`);
	console.log(`PASS installed RLS resource lifecycle ${label}`);

	return label;
}

const rlsResourceProfiles = [];

for (const profile of profiles) {
	rlsResourceProfiles.push(await verifyProfile(profile));
}

console.log(JSON.stringify({ rlsResourceProfiles }));
