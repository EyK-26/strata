/** Server-rendered React acceptance against real generated account endpoints. */
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Browser, Page, Response as BrowserResponse } from 'playwright';

import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import {
	installQualificationNotes,
	qualificationNotesModule,
} from '../tests/helpers/qualificationNotes';

import { launchChromium } from './playwright-chromium';

const auth = process.argv.find((a) => a.startsWith('--auth='))?.slice(7);

const frontend = process.argv.find((a) => a.startsWith('--frontend='))?.slice(11);

assert.ok(auth && ['cookie', 'cookie-token'].includes(auth));
assert.equal(frontend, 'react');

const mfa = process.argv.includes('--mfa');

const tenancy = process.argv.find((a) => a.startsWith('--tenancy='))?.slice(10) ?? 'none';

assert.ok(
	!process.argv.some((arg) => arg.startsWith('--database')),
	'PostgreSQL is the only database; drop the --database argument.',
);
assert.ok(tenancy === 'none' || tenancy === 'rls');
const publishedVersion = process.argv.find((a) => a.startsWith('--published='))?.slice(12);

const fixture = await createGeneratedSecurityApp(
	tenancy,
	[
		`--frontend=${frontend}`,
		`--auth=${auth}`,
		`--tenancy=${tenancy}`,
		'--cache=array',
		'--queue=sync',
		'--mail=log',
		'--no-docker',
		...(mfa ? ['--mfa'] : []),
		'--no-scim',
		'--no-metrics',
	],
	{ publishedVersion, publicProfile: true, runtimeRole: 'dedicated' },
);

let reserve: ReturnType<typeof Bun.serve> | undefined;

let origin = '';

const env = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([k]) =>
			['PATH', 'HOME', 'TMPDIR', 'USER', 'SHELL'].includes(k),
		),
	),
	APP_ENV: 'local',
	APP_URL: origin,
	PORT: '0',
	HOST: '127.0.0.1',
	DATABASE_URL: fixture.runtimeUrl,
	APP_DATABASE_URL: fixture.runtimeUrl,
	OPERATIONS_DATABASE_URL: fixture.operationsUrl ?? '',
	MIGRATION_DATABASE_URL: '',
	SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
	JWT_SECRET: crypto.randomUUID() + crypto.randomUUID(),
	TOKEN_HASH_PEPPER: crypto.randomUUID(),
	FEATURE_FIELD_ENCRYPTION: 'false',
	KMS_ENCRYPTION_KEYRING: JSON.stringify({
		version: 2,
		activeKeyId: 'fixture',
		encryptionKeys: {
			fixture: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
		},
		lookupKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
	}),
	AUTH_DEV_HEADERS: 'true',
	JWT_TTL_SECONDS: '3600',
	TENANCY_DRIVER: tenancy,
	OTEL_SDK_DISABLED: 'true',
};

const failures: unknown[] = [];

type PipedChild = ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>;

interface OwnedChild {
	child: PipedChild;
	observation: Promise<PromiseSettledResult<unknown>[]>;
	output: string;
	error: string;
	label: string;
	listener: string;
	group: boolean;
	stopRequested: boolean;
	terminal?: PromiseSettledResult<number>;
}

const activeCommands = new Set<PipedChild>();

let server: OwnedChild | undefined;

let browser: Browser | undefined;

let page: Page | undefined;

let interrupted = false,
	fixtureSafe = true;

const interruption = new Error('Server-rendered React verification interrupted by SIGTERM.');

const cancellation = new AbortController();

let terminationTimer: ReturnType<typeof setTimeout> | undefined;

const responseTasks = new Set<Promise<void>>();

const responseFailures: unknown[] = [];

function throwFailures(errors: unknown[], message: string): void {
	if (errors.length === 1) {
		throw errors[0];
	}

	if (errors.length > 1) {
		throw new AggregateError(errors, message);
	}
}

function checkInterrupted(): void {
	if (interrupted) {
		throw interruption;
	}
}

function hasExited(owner: OwnedChild): boolean {
	return owner.terminal?.status === 'fulfilled' || owner.child.exitCode !== null;
}

function signalChild(owner: OwnedChild, signal: NodeJS.Signals): void {
	try {
		if (signal === 'SIGTERM' && !hasExited(owner)) {
			owner.stopRequested = true;
		}

		if (owner.group) {
			process.kill(-owner.child.pid, signal);
		} else if (!hasExited(owner)) {
			owner.child.kill(signal);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
			throw error;
		}
	}
}

const terminate = () => {
	interrupted = true;
	process.exitCode = 143;
	cancellation.abort(interruption);
	for (const owner of [server]) {
		if (owner) {
			try {
				signalChild(owner, 'SIGTERM');
			} catch (error) {
				failures.push(error);
			}
		}
	}

	for (const child of activeCommands) {
		try {
			if (child.exitCode === null) {
				child.kill('SIGTERM');
			}
		} catch (error) {
			failures.push(error);
		}
	}

	terminationTimer ??= setTimeout(() => {
		for (const owner of [server]) {
			if (owner) {
				try {
					signalChild(owner, 'SIGKILL');
				} catch (error) {
					failures.push(error);
				}
			}
		}

		for (const child of activeCommands) {
			try {
				if (child.exitCode === null) {
					child.kill('SIGKILL');
				}
			} catch (error) {
				failures.push(error);
			}
		}
	}, 10000);
};

process.once('SIGTERM', terminate);
function http(input: string, init: RequestInit = {}): Promise<Response> {
	checkInterrupted();

	return fetch(input, {
		...init,
		signal: AbortSignal.any([cancellation.signal, init.signal ?? AbortSignal.timeout(10000)]),
	});
}

async function command(
	args: string[],
	commandEnv: Record<string, string | undefined> = env,
): Promise<void> {
	checkInterrupted();
	const child = Bun.spawn([process.execPath, ...args], {
		cwd: fixture.app,
		env: commandEnv,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 90000,
		killSignal: 'SIGKILL',
	});

	activeCommands.add(child);
	try {
		const results = await Promise.allSettled([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		] as const);

		const errors = results.flatMap((result) =>
			result.status === 'rejected' ? [result.reason] : [],
		);

		const [terminal, out, err] = results;

		const output =
			(out.status === 'fulfilled' ? out.value : '') + (err.status === 'fulfilled' ? err.value : '');

		if (terminal.status === 'fulfilled') {
			try {
				assert.equal(terminal.value, 0, `Installed React child ${args[0]} failed:\n${output}`);
			} catch (error) {
				errors.push(error);
			}
		}

		if (interrupted) {
			errors.push(interruption);
		}

		throwFailures(errors, 'React child exit/output collection failed.');
	} finally {
		activeCommands.delete(child);
	}
}

async function capture(
	stream: ReadableStream<Uint8Array>,
	append: (value: string) => void,
): Promise<void> {
	const reader = stream.getReader(),
		decoder = new TextDecoder();

	try {
		for (;;) {
			const { done, value } = await reader.read();

			if (done) {
				break;
			}

			append(decoder.decode(value, { stream: true }));
		}

		append(decoder.decode());
	} finally {
		reader.releaseLock();
	}
}

function observe(child: PipedChild, label: string, listener: string, group = false): OwnedChild {
	const owner: OwnedChild = {
		child,
		label,
		listener,
		group,
		stopRequested: false,
		output: '',
		error: '',
		observation: Promise.resolve([]),
	};

	const exited = child.exited.then(
		(code) => {
			owner.terminal = { status: 'fulfilled', value: code };

			return code;
		},
		(reason) => {
			owner.terminal = { status: 'rejected', reason };
			throw reason;
		},
	);

	owner.observation = Promise.allSettled([
		exited,
		capture(child.stdout, (value) => {
			owner.output = (owner.output + value).slice(-32768);
		}),
		capture(child.stderr, (value) => {
			owner.error = (owner.error + value).slice(-32768);
		}),
	]);

	return owner;
}

async function ready(owner: OwnedChild, path: string): Promise<void> {
	let available = false,
		status = 'No HTTP response';

	const deadline = Date.now() + 15000;

	while (Date.now() < deadline) {
		checkInterrupted();
		try {
			const response = await http(owner.listener + path, { signal: AbortSignal.timeout(1000) });

			available = response.ok;
			status = `${response.status}: ${await response.text()}`;
		} catch (error) {
			status = error instanceof Error ? error.message : String(error);
		}

		if (available || owner.terminal !== undefined || hasExited(owner)) {
			break;
		}

		await Bun.sleep(100);
	}

	checkInterrupted();
	assert.ok(
		available && owner.terminal === undefined && !hasExited(owner),
		`${owner.label} must become ready (${status}; exit ${owner.child.exitCode}):\n${owner.output}\n${owner.error}`,
	);
}

const cli = join(fixture.app, 'node_modules/@getstrata/cli/cli.ts');

async function start(overrides: Readonly<Record<string, string>> = {}): Promise<void> {
	checkInterrupted();
	assert.equal(server, undefined, 'Join the previous immutable backend before reboot.');
	server = observe(
		Bun.spawn([process.execPath, cli, 'start'], {
			cwd: fixture.app,
			// Official LOCAL start owns schema setup; runtime database URLs remain restricted.
			env: { ...env, ...overrides, MIGRATION_DATABASE_URL: fixture.migrationUrl },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		}),
		'Official backend CLI',
		origin,
	);
	await ready(server, '/health');
}

async function liveGroup(pid: number): Promise<number[]> {
	const live: number[] = [];

	for (const entry of await readdir('/proc')) {
		if (!/^\d+$/.test(entry)) {
			continue;
		}

		let stat: string;

		try {
			stat = await readFile(`/proc/${entry}/stat`, 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				continue;
			}

			throw error;
		}
		const fields = stat
			.slice(stat.lastIndexOf(')') + 1)
			.trim()
			.split(/\s+/);

		if (Number(fields[2]) === pid && fields[0] !== 'Z' && fields[0] !== 'X') {
			live.push(Number(entry));
		}
	}

	return live;
}

async function stopChild(owner: OwnedChild | undefined): Promise<void> {
	if (!owner) {
		return;
	}

	const errors: unknown[] = [];

	const requested = owner.stopRequested || !hasExited(owner);

	let forced = false,
		joined = false;

	try {
		signalChild(owner, 'SIGTERM');
	} catch (error) {
		errors.push(error);
	}
	const timer = setTimeout(() => {
		if (joined) {
			return;
		}

		forced = true;
		try {
			signalChild(owner, 'SIGKILL');
		} catch (error) {
			errors.push(error);
		}
	}, 10000);

	try {
		const results = await owner.observation;

		joined = true;
		for (const result of results) {
			if (result.status === 'rejected') {
				errors.push(result.reason);
			}
		}

		const terminal = results[0];

		if (terminal?.status === 'fulfilled') {
			try {
				assert.ok(requested, `${owner.label} exited before its owned stop request.`);
				assert.equal(forced, false, `${owner.label} must stop without forced SIGKILL.`);

				if (owner.group) {
					assert.ok(
						terminal.value === 0 || terminal.value === 143 || owner.child.signalCode === 'SIGTERM',
						`${owner.label} unexpected exit ${terminal.value}/${owner.child.signalCode}`,
					);
				} else {
					assert.equal(
						terminal.value,
						0,
						`${owner.label} must drain and exit successfully:\n${owner.output}\n${owner.error}`,
					);
				}

				console.log(
					JSON.stringify({
						reactOwnedShutdown: owner.label,
						code: terminal.value,
						signal: owner.child.signalCode,
					}),
				);
			} catch (error) {
				errors.push(error);
			}
		}

		// Bun can fulfill exited with 143/SIGTERM while exitCode remains null.
		if (terminal?.status !== 'fulfilled') {
			fixtureSafe = false;
			errors.push(new Error(`${owner.label} exit was not confirmed.`));
		}

		if (owner.group) {
			let members = await liveGroup(owner.child.pid);

			const deadline = Date.now() + 2000;

			while (members.length && Date.now() < deadline) {
				await Bun.sleep(100);
				members = await liveGroup(owner.child.pid);
			}

			if (members.length) {
				errors.push(
					new Error(`${owner.label} retained live process-group members: ${members.join(',')}`),
				);
				signalChild(owner, 'SIGKILL');
				const forcedDeadline = Date.now() + 2000;

				while (members.length && Date.now() < forcedDeadline) {
					await Bun.sleep(100);
					members = await liveGroup(owner.child.pid);
				}

				if (members.length) {
					fixtureSafe = false;
				}
			}
		}
	} catch (error) {
		errors.push(error);
		fixtureSafe = false;
	} finally {
		clearTimeout(timer);
	}
	try {
		await assert.rejects(
			() =>
				fetch(`${owner.listener}/health`, {
					signal: AbortSignal.timeout(2000),
				}),
			`${owner.label} listener must stop before fixture removal or reboot.`,
		);
	} catch (error) {
		errors.push(error);
		fixtureSafe = false;
	}
	throwFailures(errors, `${owner.label} shutdown failed.`);
}

const responseLog = (response: BrowserResponse): void => {
	if (response.status() < 400 || !new URL(response.url()).pathname.startsWith('/api/')) {
		return;
	}

	const task = (async () => {
		const error = await response.finished();

		if (error) {
			throw error;
		}

		// Only route/status diagnostics: never serialize auth bodies or request headers.
		console.log(`HTTP ${new URL(response.url()).pathname}: ${response.status()}`);
	})().catch((error) => {
		responseFailures.push(error);
	});

	responseTasks.add(task);
	void task.then(() => responseTasks.delete(task));
};

const accountProbe = `import assert from 'node:assert/strict';
import type {Application} from '@getstrata/core/contracts/application';
import type {SelectedSession} from '@getstrata/core/contracts/persistence';
import {bootstrapApp} from './src/bootstrap/createApp.ts';
import {User} from './src/models/User.ts';
assert.equal(process.env.MIGRATION_DATABASE_URL??'','');
const envelope={kind:'command' as const,actor:{kind:'system' as const,policy:'fixture.react-account-state'}${tenancy !== 'none' ? ',tenant:{id:1}' : ''}};
let owner:Application|undefined;const errors:unknown[]=[];
try{
 const app=await bootstrapApp({migrate:false,mode:'command',onConstructed:application=>{owner=application;return undefined;}});
 await app.invoke(envelope,async({database${tenancy === 'rls' ? ',policy' : ''}})=>{
  const mutate=async(selected:SelectedSession)=>{
   const user=await selected.model(User).where({email:'demo@example.com'${tenancy !== 'none' ? ',tenant_id:1' : ''}}).first();assert.ok(user,'Missing fixture user');
   {await user.update({is_active:process.argv.includes('--active')});}
  };
  await ${tenancy === 'rls' ? "policy.run(database,{kind:'tenant',tenantId:1},mutate)" : 'mutate(database)'};
 });
}catch(error){errors.push(error);}
if(owner)try{const stopped=await owner.stop({reason:'React account state probe complete'});if(!stopped.successful)throw new Error('React account owner did not stop cleanly',{cause:stopped});}catch(error){errors.push(error);}
if(errors.length===1)throw errors[0];if(errors.length>1)throw new AggregateError(errors,'React account state and cleanup failed.');
`;

try {
	checkInterrupted();
	reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
	const port = reserve.port;

	assert.ok(port);
	await reserve.stop(true);
	reserve = undefined;
	origin = `http://127.0.0.1:${port}`;
	env.APP_URL = origin;
	env.PORT = String(port);
	await writeFile(
		join(fixture.app, '.env'),
		(await readFile(join(fixture.app, '.env.example'), 'utf8')).replace(
			/^MIGRATION_DATABASE_URL=.*$/gm,
			'MIGRATION_DATABASE_URL=',
		),
	);
	await mkdir(join(fixture.app, 'src/modules/acceptance'), { recursive: true });
	await writeFile(
		join(fixture.app, 'src/modules/acceptance/index.ts'),
		`import type {AppModule} from '@getstrata/bootstrap/contracts';
import {jsonResponse} from '@getstrata/core/http/response';
import {parseJsonBody} from '@getstrata/core/http/validation';
import {Note} from '../../models/Note.ts';
export default {name:'acceptance',routes({kernel}){return {
'/api/v1/acceptance-identity':{GET:kernel.route(async(request,ports)=>{const user=await ports.auth.requireUser(request);return jsonResponse({id:user.id,role:user.role},{headers:{etag:'identity-v1'}});}, { auth: "required" })},
'/api/v1/acceptance-notes':{POST:kernel.route(async(request,ports)=>{await ports.auth.requireUser(request);const input=await parseJsonBody(request,value=>value as {body:string});const note=await ports.database.model(Note).create({body:input.body${tenancy !== 'none' ? ',tenant_id:ports.established.tenant.id' : ''}});return jsonResponse(note.toObject(),{status:201});}, { auth: "required" })}
};}} satisfies AppModule;`,
	);
	await installQualificationNotes(fixture.app, tenancy);
	const TENANCY_ENABLED = tenancy !== 'none';

	const qualificationModule = qualificationNotesModule(TENANCY_ENABLED);

	await mkdir(join(fixture.app, 'src/modules/notes'));
	await writeFile(join(fixture.app, 'src/modules/notes/index.ts'), qualificationModule);
	await command(['run', 'check']);
	await command(['run', 'db:migrate', '--seed'], {
		...env,
		MIGRATION_DATABASE_URL: fixture.migrationUrl,
	});

	if (mfa) {
		const cli = join(fixture.app, 'node_modules/@getstrata/cli/cli.ts');

		await command([cli, 'openapi:generate']);
		await command([cli, 'openapi:check']);
		const spec = JSON.parse(await readFile(join(fixture.app, 'docs/openapi.json'), 'utf8'));

		for (const path of [
			'/api/v1/auth/register',
			'/api/v1/auth/confirm-password',
			'/api/v1/auth/mfa',
		]) {
			assert.ok(spec.paths[path], `Missing JSON account operation ${path}`);
		}

		for (const path of ['/login', '/register', '/account/mfa']) {
			assert.equal(spec.paths[path], undefined, 'HTML account pages stay outside OpenAPI');
		}
	}

	if (tenancy !== 'none') {
		await writeFile(
			join(fixture.app, 'other-tenant.ts'),
			`import assert from 'node:assert/strict';
import type {Application} from '@getstrata/core/contracts/application';
import type {SelectedSession} from '@getstrata/core/contracts/persistence';
import {BaseRepository} from '@getstrata/core/database/baseRepository';
import {defineRepository} from '@getstrata/core/database/definitions';
import {defineTable} from '@getstrata/core/database/table';
import {bootstrapApp} from './src/bootstrap/createApp.ts';
import {Note} from './src/models/Note.ts';
assert.equal(process.env.MIGRATION_DATABASE_URL??'','');
const tenants=defineRepository({name:'FixtureBrowserTenants',table:defineTable<{id:number;slug:string},'id'>({name:'tenant',primaryKey:'id',columns:['id','slug']}),dependencies:[],create:binding=>new BaseRepository(binding)});
const envelope={kind:'command' as const,actor:{kind:'system' as const,policy:'fixture.react-other-tenant'}};
let owner:Application|undefined;const errors:unknown[]=[];
try{
 const app=await bootstrapApp({migrate:false,mode:'command',persistence:{repositories:[tenants]},onConstructed:application=>{owner=application;return undefined;}});
 const operations=app.operations;assert.ok(operations,'RLS fixture setup requires command operations');
 const other=await operations(envelope,async({database})=>{const tenant=await database.repository(tenants).create({slug:'browser-other'});assert.equal(tenant.id,2);return tenant;});
 await app.invoke({...envelope,tenant:{id:other.id}},async({database${tenancy === 'rls' ? ',policy' : ''}})=>{
  const create=async(selected:SelectedSession)=>{
   const note=await selected.model(Note).create({body:'other-tenant-note',tenant_id:other.id});assert.equal(note.get('tenant_id'),2);
   const notes=await selected.model(Note).where({tenant_id:other.id}).get();assert.deepEqual(notes.map(note=>note.get('body')),['other-tenant-note']);
  };
  await ${tenancy === 'rls' ? "policy.run(database,{kind:'tenant',tenantId:other.id},create)" : 'create(database)'};
 });
}catch(error){errors.push(error);}
if(owner)try{const stopped=await owner.stop({reason:'React other tenant fixture complete'});if(!stopped.successful)throw new Error('React tenant owner did not stop cleanly',{cause:stopped});}catch(error){errors.push(error);}
if(errors.length===1)throw errors[0];if(errors.length>1)throw new AggregateError(errors,'React tenant fixture and cleanup failed.');
`,
		);
		await command(['other-tenant.ts']);
	}

	await start();
	browser = await launchChromium();
	page = await browser.newPage({ javaScriptEnabled: false });
	const browserPage = page;

	browserPage.setDefaultTimeout(7000);
	const errors: string[] = [];

	browserPage.on('pageerror', (error) => errors.push(error.message));
	browserPage.on('response', responseLog);
	const home = await browserPage.goto(`${origin}/`);

	assert.ok(home);
	assert.equal(home.status(), 200);
	assert.match(await home.text(), /<!DOCTYPE html>/i);
	await browserPage.getByRole('heading', { name: /^Welcome to / }).waitFor();
	await browserPage.goto(`${origin}/login`);
	await browserPage.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
	assert.equal(await browserPage.locator('form[action="/login"]').getAttribute('method'), 'post');
	assert.ok(await browserPage.locator('input[name="_token"]').inputValue());

	const csrfResponse = await browserPage.request.get(`${origin}/api/v1/auth/csrf`);

	const { token: csrfToken } = (await csrfResponse.json()) as { token: string };

	assert.equal(csrfResponse.status(), 200);
	assert.equal(
		(
			await browserPage.request.post(`${origin}/api/v1/auth/login`, {
				headers: { origin: 'https://untrusted.example.test', 'x-csrf-token': csrfToken },
				data: { email: 'demo@example.com', password: 'StrataDemo!ChangeMe' },
			})
		).status(),
		403,
		'Cross-site JSON login must retain CSRF refusal',
	);
	async function login(password = 'StrataDemo!ChangeMe') {
		await browserPage.getByLabel('Email', { exact: true }).fill('demo@example.com');
		await browserPage.getByLabel('Password', { exact: true }).fill(password);
		await browserPage.getByRole('button', { name: 'Sign in', exact: true }).click();
	}

	await login('Wrong!Password123');
	await browserPage
		.getByText('These credentials do not match our records.', { exact: true })
		.waitFor();
	assert.equal(await browserPage.getByLabel('Password', { exact: true }).inputValue(), '');
	assert.equal(
		await browserPage.getByLabel('Email', { exact: true }).getAttribute('aria-invalid'),
		'true',
	);
	await login();
	await browserPage.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
	await browserPage.getByText('demo@example.com', { exact: true }).first().waitFor();
	const session = (await browserPage.context().cookies()).find((cookie) =>
		cookie.name.includes('session'),
	);

	assert.ok(session?.httpOnly, 'The authenticated cookie must be HttpOnly');
	assert.equal(session.sameSite, 'Lax');
	const identityResponse = await browserPage.request.get(`${origin}/api/v1/acceptance-identity`);

	assert.equal(identityResponse.status(), 200);
	const identity = (await identityResponse.json()) as { id: number; role: string };

	assert.ok(identity.id);
	assert.equal(identityResponse.headers().etag, 'identity-v1');
	const csrf = await browserPage.request.get(`${origin}/api/v1/auth/csrf`);

	const { token } = (await csrf.json()) as { token: string };

	const createdResponse = await browserPage.request.post(`${origin}/api/v1/acceptance-notes`, {
		headers: { origin, 'x-csrf-token': token },
		data: { body: 'browser-authenticated-write' },
	});

	assert.equal(createdResponse.status(), 201);
	const created = (await createdResponse.json()) as { id: number; body: string };

	assert.ok(created.id);
	assert.equal(created.body, 'browser-authenticated-write');
	const notesResponse = await browserPage.request.get(`${origin}/api/v1/notes`);

	const notes = (await notesResponse.json()) as { data: { id: number; tenant_id?: number }[] };

	assert.equal(notesResponse.status(), 200);
	assert.ok(notes.data.some((note) => note.id === created.id));

	if (tenancy !== 'none') {
		assert.ok(notes.data.every((note) => note.tenant_id === 1));
	}

	await browserPage.reload();
	await browserPage.getByRole('button', { name: 'Sign out', exact: true }).waitFor();

	if (mfa) {
		await browserPage.goto(`${origin}/account/mfa`);
		await browserPage.getByRole('heading', { name: 'Authenticator app', exact: true }).waitFor();
		const secret = await browserPage.locator('input[name="secret"]').inputValue();

		assert.ok(secret);
		await browserPage.goto(`${origin}/confirm-password`);
		await browserPage.getByLabel('Current password', { exact: true }).fill('StrataDemo!ChangeMe');
		await browserPage.getByRole('button', { name: 'Confirm', exact: true }).click();
		const { generateTotp } = await import(fixture.resolve('@getstrata/core/security/totp'));

		// Confirmation redirects back to setup, which issues a new secret.
		const confirmedSecret = await browserPage.locator('input[name="secret"]').inputValue();

		await browserPage
			.getByLabel('Confirmation code', { exact: true })
			.fill(generateTotp(confirmedSecret));
		await browserPage.getByRole('button', { name: 'Enable MFA', exact: true }).click();
		await browserPage.getByRole('heading', { name: 'Recovery codes', exact: true }).waitFor();
		const firstCode = browserPage.locator('li code').first();

		await firstCode.waitFor({ state: 'visible' });
		const recovery = await firstCode.textContent();

		assert.ok(recovery);
		assert.equal(
			(await browserPage.request.get(`${origin}/api/v1/acceptance-identity`)).status(),
			401,
			'Enrollment must revoke the previous authenticated session',
		);
		await browserPage.goto(`${origin}/login`);
		await login();
		await browserPage.getByRole('heading', { name: 'Two-factor code', exact: true }).waitFor();
		await browserPage.getByLabel('Authenticator or recovery code', { exact: true }).fill(recovery);
		await browserPage.getByRole('button', { name: 'Continue', exact: true }).click();
		await browserPage.getByRole('button', { name: 'Sign out', exact: true }).click();
		await browserPage.goto(`${origin}/login`);
		await login();
		await browserPage.getByLabel('Authenticator or recovery code', { exact: true }).fill(recovery);
		await browserPage.getByRole('button', { name: 'Continue', exact: true }).click();
		await browserPage.getByText('That code is not valid.', { exact: true }).waitFor();
		await browserPage
			.getByLabel('Authenticator or recovery code', { exact: true })
			.fill(generateTotp(confirmedSecret, Math.floor(Date.now() / 30_000) + 1));
		await browserPage.getByRole('button', { name: 'Continue', exact: true }).click();
		await browserPage.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
	} else {
		await writeFile(join(fixture.app, 'account-state.ts'), accountProbe);
		await command(['account-state.ts']);
		assert.equal(
			(await browserPage.request.get(`${origin}/api/v1/acceptance-identity`)).status(),
			401,
			'Disabled accounts must invalidate the real session guard',
		);
		await command(['account-state.ts', '--active']);
		await browserPage.request.post(`${origin}/api/v1/auth/logout`, {
			headers: { origin, 'x-csrf-token': token },
			data: {},
		});
		await browserPage.goto(`${origin}/login`);
		await login();
		await browserPage.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
	}

	await browserPage.getByRole('button', { name: 'Sign out', exact: true }).click();
	assert.equal(
		(await browserPage.request.get(`${origin}/api/v1/acceptance-identity`)).status(),
		401,
	);
	await browserPage.goto(`${origin}/login`);
	await browserPage.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
	// Restart with a fresh, small budget after the complete account journey.
	await stopChild(server);
	server = undefined;
	await start({
		LOGIN_RATE_LIMIT_PER_WINDOW: '2',
		LOGIN_RATE_LIMIT_WINDOW_SECONDS: '60',
		AUTH_BASIC_ENABLED: 'true',
	});
	await browserPage.goto(`${origin}/forgot-password`);
	const csrfField = await browserPage.locator('input[name="_token"]').inputValue();

	const limitEmail = `credential-limit-${crypto.randomUUID()}@example.test`;

	const apiHeaders = { origin, 'x-csrf-token': csrfField };

	const browserReset = await browserPage.request.post(`${origin}/forgot-password`, {
		form: { _token: csrfField, email: limitEmail },
		headers: { origin },
		maxRedirects: 0,
	});

	assert.equal(browserReset.status(), 302);
	assert.equal(browserReset.headers().location, '/forgot-password');
	const requestJsonReset = (email: string) =>
		browserPage.request.post(`${origin}/api/v1/auth/forgot-password`, {
			headers: apiHeaders,
			data: { email },
		});

	const jsonReset = await requestJsonReset(limitEmail.toUpperCase());

	assert.equal(jsonReset.status(), 200);
	assert.deepEqual(await jsonReset.json(), { ok: true });
	const recoveryRefused = await requestJsonReset(limitEmail);

	assert.equal(recoveryRefused.status(), 429, 'Browser and API recovery share the account budget');
	assert.equal(recoveryRefused.headers()['retry-after'], '60');
	const password = 'Invalid!Password123';

	const requestBrowserLogin = () =>
		browserPage.request.post(`${origin}/login`, {
			form: { _token: csrfField, email: limitEmail, password },
			headers: { origin },
			maxRedirects: 0,
		});

	const browserLogin = await requestBrowserLogin();

	assert.equal(
		browserLogin.status(),
		200,
		'Recovery exhaustion must not block password verification',
	);
	assert.match(await browserLogin.text(), /These credentials do not match our records/);
	const jsonLogin = await browserPage.request.post(`${origin}/api/v1/auth/login`, {
		headers: apiHeaders,
		data: { email: limitEmail.toUpperCase(), password },
	});

	assert.equal(jsonLogin.status(), 422);
	assert.deepEqual(await jsonLogin.json(), { error: 'Invalid credentials' });

	const refused =
		auth === 'cookie'
			? await requestBrowserLogin()
			: await browserPage.request.get(`${origin}/api/v1/auth/me`, {
					headers: { authorization: `Basic ${btoa(`${limitEmail}:${password}`)}` },
				});

	assert.equal(refused.status(), 429, 'Browser and API logins share the account budget');
	assert.equal(refused.headers()['retry-after'], '60');
	assert.deepEqual(errors, [], 'React documents must work without client JavaScript');
	checkInterrupted();
} catch (error) {
	failures.push(error);
	for (const owner of [server]) {
		if (owner) {
			console.error(`${owner.label}:\n${owner.output}\n${owner.error}`);
		}
	}
} finally {
	// Close the browser graph and join async diagnostics before removing any fixture resources.
	page?.removeListener('response', responseLog);
	// browser.newPage owns an implicit context: finish page disposal before browser disposal.
	const browserClosers: readonly [string, () => Promise<void> | undefined][] = [
		['Page', () => page?.close({ runBeforeUnload: false })],
		['Browser', () => browser?.close()],
	];

	for (const [label, close] of browserClosers) {
		let closeTimer: ReturnType<typeof setTimeout> | undefined;

		try {
			await Promise.race([
				Promise.resolve().then(close),
				new Promise<never>((_, reject) => {
					closeTimer = setTimeout(
						() => reject(new Error(`${label} cleanup deadline exceeded; fixture retained.`)),
						10000,
					);
				}),
			]);
		} catch (error) {
			failures.push(error);
			fixtureSafe = false;
		} finally {
			if (closeTimer) {
				clearTimeout(closeTimer);
			}
		}
	}

	if (browser?.isConnected() || (page && !page.isClosed())) {
		fixtureSafe = false;
		failures.push(new Error('Browser/page remains open; fixture retained.'));
	}

	let loggingTimer: ReturnType<typeof setTimeout> | undefined;

	try {
		const logged = await Promise.race([
			Promise.allSettled([...responseTasks]),
			new Promise<never>((_, reject) => {
				loggingTimer = setTimeout(
					() => reject(new Error('Browser diagnostic join deadline exceeded.')),
					10000,
				);
			}),
		]);

		for (const result of logged) {
			if (result.status === 'rejected') {
				failures.push(result.reason);
			}
		}
	} catch (error) {
		failures.push(error);
		fixtureSafe = false;
	} finally {
		if (loggingTimer) {
			clearTimeout(loggingTimer);
		}
	}
	failures.push(...responseFailures);
	try {
		await stopChild(server);
	} catch (error) {
		failures.push(error);
	}
	for (const reservation of [reserve]) {
		if (reservation) {
			try {
				await reservation.stop(true);
			} catch (error) {
				failures.push(error);
			}
		}
	}

	if (activeCommands.size) {
		fixtureSafe = false;
		failures.push(new Error('Short children remain active; fixture retained.'));
	}

	if (fixtureSafe) {
		try {
			await fixture.close();
		} catch (error) {
			failures.push(error);
		}
	} else {
		failures.push(new Error('Fixture retained because child/browser shutdown was not confirmed.'));
	}

	if (terminationTimer) {
		clearTimeout(terminationTimer);
	}

	if (interrupted) {
		failures.push(interruption);
	}

	process.removeListener('SIGTERM', terminate);
}
throwFailures(failures, 'Server-rendered React verification and cleanup failed.');
console.log(
	`PASS server-rendered postgres/${tenancy}/${frontend}/${auth}${mfa ? '/mfa' : ''}: native forms, CSRF, session guard, reload, logout, account state and confirmed cleanup`,
);
