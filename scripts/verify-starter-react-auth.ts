/** Server-rendered React acceptance against real generated account endpoints. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';
import type { Browser, Locator, Page, Response as BrowserResponse } from 'playwright';

import {
	availablePort,
	createChildSupervisor,
	type ObservedChild,
	throwFailures,
} from '../tests/helpers/childSupervisor';
import { createGeneratedSecurityApp } from '../tests/helpers/generatedSecurityApp';
import {
	installQualificationNotes,
	qualificationNotesModule,
} from '../tests/helpers/qualificationNotes';

import { applicationSpecifier } from './generated-app.ts';
import { launchChromium } from './playwright-chromium';

const auth = process.argv.find((a) => a.startsWith('--auth='))?.slice(7);

const frontend = process.argv.find((a) => a.startsWith('--frontend='))?.slice(11);

assert.ok(auth && ['cookie', 'cookie-token'].includes(auth));
assert.equal(frontend, 'react');

const mfa = process.argv.includes('--mfa');

const tenancy = process.argv.find((a) => a.startsWith('--tenancy='))?.slice(10) ?? 'none';

assert.ok(tenancy === 'none' || tenancy === 'rls');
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
		'--no-scim',
		'--no-metrics',
	],
	{ publicProfile: true, runtimeRole: 'dedicated' },
);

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
	TOKEN_HASH_PEPPER: crypto.randomUUID(),
	KMS_ENCRYPTION_KEYRING: JSON.stringify({
		version: 2,
		activeKeyId: 'fixture',
		encryptionKeys: {
			fixture: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
		},
		lookupKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
	}),
	AUTH_DEV_HEADERS: 'true',
	TENANCY_DRIVER: tenancy,
	OTEL_SDK_DISABLED: 'true',
};

const failures: unknown[] = [];

interface OwnedServer extends ObservedChild {
	label: string;
	listener: string;
}

let server: OwnedServer | undefined;

let browser: Browser | undefined;

let page: Page | undefined;

let fixtureSafe = true;

const supervisor = createChildSupervisor({
	interruption: 'Server-rendered React verification interrupted by SIGTERM.',
	failures,
});

const http = supervisor.fetch;

const responseTasks = new Set<Promise<void>>();

const responseFailures: unknown[] = [];

function headerFields(value: string | undefined): string[] {
	return (
		value
			?.toLowerCase()
			.split(',')
			.map((field) => field.trim()) ?? []
	);
}

function assertNoStore(response: Pick<BrowserResponse, 'headers' | 'url'> | null): void {
	assert.ok(response, 'Expected a network response');
	const cacheControl = response.headers()['cache-control'];

	const directives = headerFields(cacheControl);

	assert.ok(
		directives.includes('no-store') && !directives.includes('public'),
		`Expected no-store for ${new URL(response.url()).pathname}, received ${cacheControl}`,
	);
}

function hasExited(owner: OwnedServer): boolean {
	return owner.terminal?.status === 'fulfilled' || owner.child.exitCode !== null;
}

async function command(
	args: string[],
	commandEnv: Record<string, string | undefined> = env,
): Promise<void> {
	await supervisor.run([process.execPath, ...args], {
		cwd: fixture.app,
		env: commandEnv,
		timeout: 90000,
		expectCode: 0,
		exitMessage: (output) => `Installed React child ${args[0]} failed:\n${output}`,
		failure: 'React child exit/output collection failed.',
	});
}

async function ready(owner: OwnedServer, path: string): Promise<void> {
	let available = false,
		status = 'No HTTP response';

	const deadline = Date.now() + 15000;

	while (Date.now() < deadline) {
		supervisor.check();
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

	supervisor.check();
	assert.ok(
		available && owner.terminal === undefined && !hasExited(owner),
		`${owner.label} must become ready (${status}; exit ${owner.child.exitCode}):\n${owner.output}\n${owner.error}`,
	);
}

const cli = join(fixture.app, 'node_modules/.bin/strata');

async function start(overrides: Readonly<Record<string, string>> = {}): Promise<void> {
	supervisor.check();
	assert.equal(server, undefined, 'Join the previous immutable backend before reboot.');
	server = Object.assign(
		supervisor.observe(
			Bun.spawn([process.execPath, cli, 'start'], {
				cwd: fixture.app,
				// Official LOCAL start owns schema setup; runtime database URLs remain restricted.
				env: { ...env, ...overrides, MIGRATION_DATABASE_URL: fixture.migrationUrl },
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
			}),
		),
		{ label: 'Official backend CLI', listener: origin },
	);
	await ready(server, '/health');
}

async function stopChild(owner: OwnedServer | undefined): Promise<void> {
	if (!owner) {
		return;
	}

	const errors: unknown[] = [];

	try {
		const outcome = await supervisor.stop(owner);

		errors.push(...outcome.errors);
		const terminal = outcome.terminal;

		if (terminal?.status === 'fulfilled') {
			try {
				assert.ok(outcome.requested, `${owner.label} exited before its owned stop request.`);
				assert.equal(outcome.forced, false, `${owner.label} must stop without forced SIGKILL.`);
				assert.equal(
					terminal.value,
					0,
					`${owner.label} must drain and exit successfully:\n${owner.output}\n${owner.error}`,
				);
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
	} catch (error) {
		errors.push(error);
		fixtureSafe = false;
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
import type {Database} from '@getstrata/framework/database';
import {bootApplication,type BootstrappedApp} from '@getstrata/framework/application';import definition from '${applicationSpecifier()}';
import {User} from './src/models/User.ts';
assert.equal(process.env.MIGRATION_DATABASE_URL??'','');
const envelope={kind:'command' as const,actor:{kind:'system' as const,policy:'fixture.react-account-state'}${tenancy !== 'none' ? ',tenant:{id:1}' : ''}};
let owner:BootstrappedApp['application']|undefined;const errors:unknown[]=[];
try{
 const app=await bootApplication(definition, {migrate:false,mode:'command'});owner=app.application;
 await app.invoke(envelope,async({database${tenancy === 'rls' ? ',policy' : ''}})=>{
  const mutate=async(selected:Database)=>{
   const user=await selected.model(User).where({email:'demo@example.com'${tenancy !== 'none' ? ',tenant_id:1' : ''}}).first();assert.ok(user,'Missing fixture user');
   const active=process.argv.includes('--active');
   await user.set('is_active',active).save();
   const saved=await selected.model(User).where({id:user.get('id')}).first();
   assert.equal(saved?.get('is_active'),active);
  };
  await ${tenancy === 'rls' ? "policy.run(database,{kind:'tenant',tenantId:1},mutate)" : 'mutate(database)'};
 });
}catch(error){errors.push(error);}
if(owner)try{const stopped=await owner.stop({reason:'React account state probe complete'});if(!stopped.successful)throw new Error('React account owner did not stop cleanly',{cause:stopped});}catch(error){errors.push(error);}
if(errors.length===1)throw errors[0];if(errors.length>1)throw new AggregateError(errors,'React account state and cleanup failed.');
`;

/** A JSON client with its own cookie jar, as a script or mobile app would sign in. */
async function apiSession(credentials: Readonly<Record<string, string>>) {
	assert.ok(browser);
	const context = await browser.newContext();

	const csrf = async () => {
		const response = await context.request.get(`${origin}/api/v1/auth/csrf`);

		assert.equal(response.status(), 200, 'A CSRF token is available to every visitor');

		return ((await response.json()) as { token: string }).token;
	};

	const post = async (path: string, data: object) =>
		context.request.post(`${origin}${path}`, {
			headers: { origin, 'x-csrf-token': await csrf() },
			data,
		});

	assert.equal((await post('/api/v1/auth/login', credentials)).status(), 200);

	return { context, post };
}

/** An owner invites the registered account by email; it accepts and becomes a member. */
async function invitationJourney(
	invitee: Readonly<Record<string, string>>,
	owner: Readonly<Record<string, string>>,
): Promise<void> {
	const admin = new SQL(fixture.migrationUrl);

	try {
		await admin`UPDATE workspace_memberships SET role = 'owner'
			WHERE user_id = (SELECT id FROM users WHERE email = ${owner.email ?? ''})`;
		// An account whose home is another workspace, which this workspace can also invite.
		await admin`INSERT INTO tenant (id, slug) VALUES (900, 'elsewhere')`;
		await admin`INSERT INTO users SELECT (jsonb_populate_record(u,
			'{"id": 900, "tenant_id": 900, "email": "away@example.test", "email_lookup": "away@example.test"}')).*
			FROM users u WHERE email = ${owner.email ?? ''}`;
	} finally {
		await admin.close();
	}

	const joining = await apiSession(invitee);

	const inviting = await apiSession(owner);

	try {
		assert.equal((await joining.context.request.get(`${origin}/api/v1/notes`)).status(), 403);
		assert.equal((await joining.post('/api/v1/auth/workspace-invitation', {})).status(), 404);
		const memberships = '/api/v1/workspace/memberships';

		const unknown = { action: 'invite', email: 'nobody@example.test' };

		assert.equal((await inviting.post(memberships, unknown)).status(), 202);
		const away = { action: 'invite', email: 'away@example.test' };

		assert.equal((await joining.post(memberships, away)).status(), 403);
		assert.equal((await inviting.post(memberships, away)).status(), 202);
		const invitation = { action: 'invite', email: invitee.email?.toUpperCase() };

		assert.equal((await inviting.post(memberships, invitation)).status(), 202);
		// The invitee accepts on the page the mail links to.
		const invited = await joining.context.newPage();

		await invited.goto(`${origin}/invitation`);
		const [accepted] = await Promise.all([
			invited.waitForResponse((candidate) => candidate.request().method() === 'POST'),
			invited.getByRole('button', { name: /^Join / }).click(),
		]);

		assert.equal(accepted.status(), 302);
		await invited.getByText('You joined the workspace.', { exact: true }).waitFor();
		assert.equal((await joining.context.request.get(`${origin}/api/v1/notes`)).status(), 200);
		await newcomerInvitationJourney(inviting.post);
	} finally {
		await joining.context.close();
		await inviting.context.close();
	}
}

/** The newest invitation link the log mail driver printed for an address. */
function invitationLink(email: string): string | undefined {
	const mail = server?.output
		.split('\n')
		.filter((line) => line.includes('"channel":"mail"') && line.includes(email))
		.map((line) => (JSON.parse(line) as { body: string }).body)
		.findLast((body) => body.includes('/invitation?'));

	return mail && /https?:\/\/\S+/.exec(mail)?.[0];
}

/** Someone without an account follows the invitation mail all the way into the workspace. */
async function newcomerInvitationJourney(
	invite: (path: string, data: object) => Promise<{ status(): number }>,
): Promise<void> {
	assert.ok(browser);
	const email = `stranger-${crypto.randomUUID()}@example.test`;

	const password = 'Stranger!Password123';

	const invitation = { action: 'invite', email };

	assert.equal((await invite('/api/v1/workspace/memberships', invitation)).status(), 202);

	const context = await browser.newContext();

	try {
		const visitor = await context.newPage();

		const press = async (name: string | RegExp) => {
			const [response] = await Promise.all([
				visitor.waitForResponse((candidate) => candidate.request().method() === 'POST'),
				visitor.getByRole('button', { name }).click(),
			]);

			return response;
		};

		let link = invitationLink(email);

		for (let attempt = 0; !link && attempt < 100; attempt += 1) {
			await Bun.sleep(100);
			link = invitationLink(email);
		}

		assert.ok(link, 'The invitation is mailed');
		// One mail, two clicks and a form: the link is the proof of the address.
		await visitor.goto(link);
		await visitor.locator('#page-content').getByRole('link', { name: 'Create account' }).click();
		await visitor.getByText(email).waitFor();
		await visitor.getByLabel('Name', { exact: true }).fill('Stranger');
		await visitor.getByLabel('Password', { exact: true }).fill(password);
		assert.equal((await press('Create account')).status(), 302);
		await visitor.waitForURL(`${origin}/`);
		await visitor.getByText('You joined the workspace.', { exact: true }).waitFor();
		assert.equal((await context.request.get(`${origin}/api/v1/notes`)).status(), 200);
	} finally {
		await context.close();
	}
}

/** A registered account that no workspace administrator has invited yet. */
async function nonMemberJourney(browserPage: Page, owner?: Record<string, string>): Promise<void> {
	const email = `newcomer-${crypto.randomUUID()}@example.test`;

	const password = 'Newcomer!Password123';

	const signedIn = async () => {
		await browserPage.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
		await browserPage.getByText(email, { exact: true }).waitFor();
		assert.equal(await browserPage.getByRole('link', { name: 'Sign in' }).count(), 0);
	};

	const press = async (name: string) => {
		const [response] = await Promise.all([
			browserPage.waitForResponse((candidate) => candidate.request().method() === 'POST'),
			browserPage.getByRole('button', { name, exact: true }).click(),
		]);

		return response;
	};

	await browserPage.goto(`${origin}/register`);
	await browserPage.getByLabel('Name', { exact: true }).fill('Newcomer');
	await browserPage.getByLabel('Email', { exact: true }).fill(email);
	await browserPage.getByLabel('Password', { exact: true }).fill(password);
	assert.equal((await press('Create account')).status(), 302);
	await browserPage.goto(`${origin}/login`);
	await browserPage.getByLabel('Email', { exact: true }).fill(email);
	await browserPage.getByLabel('Password', { exact: true }).fill(password);
	assert.equal((await press('Sign in')).status(), 302);
	// The unverified account is sent to verification, then verifies its address.
	await browserPage.goto(`${origin}/login`);
	await signedIn();
	const admin = new SQL(fixture.migrationUrl);

	try {
		await admin`UPDATE users SET email_verified_at = NOW() WHERE email = ${email}`;
	} finally {
		await admin.close();
	}

	// A non-member reads public pages as a guest does, and is signed in all the same.
	for (const path of ['/', '/login', '/register', '/forgot-password']) {
		const response = await browserPage.goto(`${origin}${path}`);

		assert.equal(response?.status(), 200, `${path} leads to the home page`);
		assert.equal(new URL(browserPage.url()).pathname, '/');
		await signedIn();
	}

	const missing = await browserPage.goto(`${origin}/no-such-page`);

	assert.equal(missing?.status(), 404);
	await signedIn();

	const invitee: Record<string, string> = { email, password };

	if (mfa) {
		await browserPage.goto(`${origin}/account/mfa`);
		await browserPage.getByLabel('Current password', { exact: true }).fill(password);
		assert.equal((await press('Confirm')).status(), 302);
		await browserPage.getByRole('heading', { name: 'Authenticator app', exact: true }).waitFor();
		const { generateTotp } = await import('../src/core/security/totp');

		const secret = (await browserPage.getByText('Setup key:').locator('code').textContent()) ?? '';

		await browserPage.getByLabel('Confirmation code', { exact: true }).fill(generateTotp(secret));
		assert.equal((await press('Enable MFA')).status(), 200);
		await browserPage.getByRole('heading', { name: 'Recovery codes', exact: true }).waitFor();
		invitee.mfa_code = (await browserPage.locator('li code').first().textContent()) ?? '';
	}

	await browserPage.goto(`${origin}/`);
	assert.equal((await press('Sign out')).status(), 302);
	await browserPage.getByRole('link', { name: 'Sign in', exact: true }).first().waitFor();

	if (owner) {
		await invitationJourney(invitee, owner);
	}
}

try {
	supervisor.check();
	const port = await availablePort();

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
		`import type {AppModule} from '@getstrata/framework/application';
import {jsonResponse} from '@getstrata/framework/http';
import {defineRoutes,get,post,type Context} from '@getstrata/framework/routes';
import {Note} from '../../models/Note.ts';
export default {name:'acceptance',routes:defineRoutes({
identity:get('/acceptance-identity',({user}:Context)=>jsonResponse({id:user.id,role:user.role},{headers:{etag:'identity-v1'}}),{auth:'required'}),
notes:post('/acceptance-notes',async({request,database,tenant}:Context)=>{const input=(await request.json()) as {body:string};const note=await database.model(Note).create({body:input.body${tenancy !== 'none' ? ',tenant_id:tenant.id' : ''}});return jsonResponse(note.toObject(),{status:201});},{auth:'required'})
}),webRoutes:defineRoutes({
cachePolicy:get('/acceptance-cache-policy',()=>new Response('<!DOCTYPE html><title>Cache policy</title>',{
  headers:{'Content-Type':'text/html','Cache-Control':'private, max-age=60','Vary':'Accept-Language'},
}),{auth:'required'})
})} satisfies AppModule;`,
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
		const cli = join(fixture.app, 'node_modules/.bin/strata');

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
import {defineTable,type Database} from '@getstrata/framework/database';
import {bootApplication,type BootstrappedApp} from '@getstrata/framework/application';import definition from '${applicationSpecifier()}';
import {Note} from './src/models/Note.ts';
assert.equal(process.env.MIGRATION_DATABASE_URL??'','');
const tenants=defineTable<{id:number;slug:string},'id'>({name:'tenant',primaryKey:'id',columns:['id','slug']});
const envelope={kind:'command' as const,actor:{kind:'system' as const,policy:'fixture.react-other-tenant'}};
let owner:BootstrappedApp['application']|undefined;const errors:unknown[]=[];
try{
 const app=await bootApplication(definition, {migrate:false,mode:'command'});owner=app.application;
 const operations=app.operations;assert.ok(operations,'RLS fixture setup requires command operations');
 const other=await operations(envelope,async({database})=>{const tenant=await database.table(tenants).create({slug:'browser-other'});assert.equal(tenant.id,2);return tenant;});
 await app.invoke({...envelope,tenant:{id:other.id}},async({database${tenancy === 'rls' ? ',policy' : ''}})=>{
  const create=async(selected:Database)=>{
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
	const stylesheet = await browserPage.request.get(`${origin}/assets/site.css`);

	assert.equal(stylesheet.status(), 200);
	assert.deepEqual(headerFields(stylesheet.headers()['cache-control']).sort(), [
		'max-age=0',
		'must-revalidate',
		'public',
	]);
	assertNoStore(await browserPage.goto(`${origin}/login`));
	await browserPage.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
	const signIn = browserPage.getByRole('button', { name: 'Sign in', exact: true });

	const loginForm = browserPage.locator('form').filter({ has: signIn });

	assert.equal(await loginForm.getAttribute('method'), 'post');
	assert.equal(await loginForm.evaluate((form) => Reflect.get(form, 'action')), `${origin}/login`);
	assert.ok(await loginForm.locator('input[name="_token"]').inputValue());

	const csrfResponse = await browserPage.request.get(`${origin}/api/v1/auth/csrf`);

	const { token: csrfToken } = (await csrfResponse.json()) as { token: string };

	assert.equal(csrfResponse.status(), 200);
	assertNoStore(csrfResponse);
	const csrfRefusal = await browserPage.request.post(`${origin}/api/v1/auth/login`, {
		headers: { origin: 'https://untrusted.example.test', 'x-csrf-token': csrfToken },
		data: { email: 'demo@example.com', password: 'StrataDemo!ChangeMe' },
	});

	assert.equal(csrfRefusal.status(), 403, 'Cross-site JSON login must retain CSRF refusal');
	assertNoStore(csrfRefusal);
	async function submit(button: Locator, path: string) {
		const [response] = await Promise.all([
			browserPage.waitForResponse(
				(candidate) =>
					candidate.url() === `${origin}${path}` && candidate.request().method() === 'POST',
			),
			button.click(),
		]);

		return response;
	}

	const emailField = browserPage.getByLabel('Email', { exact: true });

	const passwordField = browserPage.getByLabel('Password', { exact: true });

	async function login(password = 'StrataDemo!ChangeMe') {
		await emailField.fill('demo@example.com');
		await passwordField.fill(password);

		return submit(signIn, '/login');
	}

	const tooLongPassword = 'form-validation-only'.repeat(60);

	const invalidLogin = await login(tooLongPassword);

	assert.equal(invalidLogin.status(), 422);
	assertNoStore(invalidLogin);
	await loginForm.getByRole('alert').waitFor();
	assert.equal(await emailField.inputValue(), 'demo@example.com');
	assert.ok(!(await passwordField.inputValue()), 'Validation must leave the password field empty');
	assert.equal(await passwordField.getAttribute('aria-invalid'), 'true');
	assert.ok(
		!(await invalidLogin.text()).includes(tooLongPassword),
		'Validation must omit the submitted password',
	);
	assertNoStore(await login('Wrong!Password123'));
	await browserPage
		.getByText('These credentials do not match our records.', { exact: true })
		.waitFor();
	assert.equal(await passwordField.inputValue(), '');
	assert.equal(await emailField.getAttribute('aria-invalid'), 'true');
	assertNoStore(await login());
	await browserPage.waitForURL(`${origin}/`);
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

	const authenticatedHome = await browserPage.reload();

	assert.ok(authenticatedHome);
	assert.equal(authenticatedHome.status(), 200);
	assertNoStore(authenticatedHome);
	assert.ok(headerFields(authenticatedHome.headers()['cache-control']).includes('private'));
	await browserPage.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
	const explicitPolicy = await browserPage.request.get(`${origin}/acceptance-cache-policy`);

	assert.equal(explicitPolicy.status(), 200);
	assert.equal(explicitPolicy.headers()['cache-control'], 'private, no-store');
	const vary = headerFields(explicitPolicy.headers().vary);

	assert.ok(['accept-language', 'cookie', 'authorization'].every((field) => vary.includes(field)));

	let ownerRecoveryCode: string | undefined;

	if (mfa) {
		// Setup shows no QR code until the password is confirmed, then returns to setup.
		assertNoStore(await browserPage.goto(`${origin}/account/mfa`));
		assert.equal(new URL(browserPage.url()).pathname, '/confirm-password');
		const confirmation = browserPage.getByRole('button', { name: 'Confirm', exact: true });

		const currentPassword = browserPage.getByLabel('Current password', { exact: true });

		await currentPassword.fill('Wrong!Password123');
		const refusedPassword = await submit(
			confirmation,
			'/confirm-password?redirect=%2Faccount%2Fmfa',
		);

		assert.equal(refusedPassword.status(), 422);
		await currentPassword.fill('StrataDemo!ChangeMe');
		assertNoStore(await submit(confirmation, '/confirm-password?redirect=%2Faccount%2Fmfa'));
		await browserPage.getByRole('heading', { name: 'Authenticator app', exact: true }).waitFor();
		const secret = (await browserPage.getByText('Setup key:').locator('code').textContent()) ?? '';

		assert.ok(secret);
		const setupQr = browserPage
			.getByRole('img', { name: 'Authenticator setup QR code', exact: true })
			.and(browserPage.locator('svg'));

		await setupQr.waitFor({ state: 'visible' });
		assert.ok(await setupQr.locator('path[d]').count(), 'Setup QR code must contain vector paths');
		const setupUri = await browserPage
			.getByRole('link', { name: 'Open authenticator', exact: true })
			.getAttribute('href');

		assert.ok(
			setupUri?.startsWith('otpauth://totp/') &&
				new URL(setupUri).searchParams.get('secret') === secret,
			'The authenticator link must carry the setup key',
		);
		assert.ok(
			(await browserPage.getByText('Setup key:').locator('code').textContent()) === secret,
			'The setup key must also be available for manual entry',
		);
		const { generateTotp } = await import('../src/core/security/totp');

		const enroll = browserPage.getByRole('button', { name: 'Enable MFA', exact: true });

		const setupToken = await browserPage
			.locator('form')
			.filter({ has: enroll })
			.locator('input[name="_token"]')
			.inputValue();

		const confirmationCode = browserPage.getByLabel('Confirmation code', { exact: true });

		await confirmationCode.fill('abcdef');
		const mistyped = await submit(enroll, '/account/mfa');

		assert.equal(mistyped.status(), 422);
		await browserPage.getByText(/Could not confirm that code/).waitFor();
		const secretField = browserPage.getByText('Setup key:').locator('code');

		assert.equal(await secretField.textContent(), secret, 'A mistyped code keeps the secret');
		await browserPage.reload();
		await browserPage.goto(`${origin}/account/mfa`);
		assert.equal(await secretField.textContent(), secret, 'A reload keeps the secret');
		await confirmationCode.fill(generateTotp(secret));
		assertNoStore(await submit(enroll, '/account/mfa'));
		await browserPage.getByRole('heading', { name: 'Recovery codes', exact: true }).waitFor();
		assert.equal(await setupQr.count(), 0, 'Enrollment removes the setup QR code');
		const firstCode = browserPage.locator('li code').first();

		await firstCode.waitFor({ state: 'visible' });
		const recovery = await firstCode.textContent();

		assert.ok(recovery);
		ownerRecoveryCode = (await browserPage.locator('li code').nth(1).textContent()) ?? undefined;
		const replacement = (await browserPage.context().cookies()).find(
			(cookie) => cookie.name === session.name,
		);

		assert.ok(replacement?.httpOnly);
		assert.notEqual(replacement.value, session.value);
		assert.equal(
			(await browserPage.request.get(`${origin}/api/v1/acceptance-identity`)).status(),
			200,
			'Enrollment must keep the replacement session authenticated',
		);
		const previous = await browser.newContext({ javaScriptEnabled: false });

		try {
			await previous.addCookies([session]);
			assert.equal(
				(await previous.request.get(`${origin}/api/v1/acceptance-identity`)).status(),
				401,
				'Enrollment must revoke the previous authenticated session',
			);
		} finally {
			await previous.close();
		}
		const signOut = browserPage.getByRole('button', { name: 'Sign out', exact: true });

		const recoveryToken = await browserPage
			.locator('form')
			.filter({ has: signOut })
			.locator('input[name="_token"]')
			.inputValue();

		assert.ok(
			recoveryToken && recoveryToken !== setupToken,
			'Enrollment must rotate the form token',
		);
		const recoveryPageLogout = await submit(signOut, '/logout');

		assert.equal(
			recoveryPageLogout.status(),
			302,
			'The recovery code page can sign out immediately',
		);
		assertNoStore(recoveryPageLogout);
		assert.equal(
			(await browserPage.request.get(`${origin}/api/v1/acceptance-identity`)).status(),
			401,
		);
		await browserPage.goto(`${origin}/login`);
		const [challengePage, challengeRedirect] = await Promise.all([
			browserPage.waitForResponse(
				(response) =>
					response.url() === `${origin}/login/mfa` && response.request().method() === 'GET',
			),
			login(),
		]);

		assertNoStore(challengeRedirect);
		assertNoStore(challengePage);
		await browserPage.getByRole('heading', { name: 'Two-factor code', exact: true }).waitFor();
		const continueMfa = browserPage.getByRole('button', { name: 'Continue', exact: true });

		await browserPage.getByLabel('Authenticator or recovery code', { exact: true }).fill(recovery);
		assertNoStore(await submit(continueMfa, '/login/mfa'));
		await browserPage.getByRole('button', { name: 'Sign out', exact: true }).click();
		await browserPage.goto(`${origin}/login`);
		await login();
		await browserPage.getByLabel('Authenticator or recovery code', { exact: true }).fill(recovery);
		assertNoStore(await submit(continueMfa, '/login/mfa'));
		await browserPage
			.getByText('That authentication code is not valid.', { exact: true })
			.waitFor();
		await browserPage
			.getByLabel('Authenticator or recovery code', { exact: true })
			.fill(generateTotp(secret, Math.floor(Date.now() / 30_000) + 1));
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

	const logout = await submit(
		browserPage.getByRole('button', { name: 'Sign out', exact: true }),
		'/logout',
	);

	assert.equal(logout.status(), 302);
	assertNoStore(logout);
	await browserPage
		.getByRole('navigation', { name: 'Account' })
		.getByRole('link', { name: 'Sign in', exact: true })
		.waitFor();
	assert.equal(
		(await browserPage.request.get(`${origin}/api/v1/acceptance-identity`)).status(),
		401,
	);
	await browserPage.goto(`${origin}/login`);
	await browserPage.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();

	if (tenancy === 'rls') {
		await nonMemberJourney(
			browserPage,
			ownerRecoveryCode
				? {
						email: 'demo@example.com',
						password: 'StrataDemo!ChangeMe',
						mfa_code: ownerRecoveryCode,
					}
				: undefined,
		);
	}

	// Restart with a fresh, small budget after the complete account journey.
	await stopChild(server);
	server = undefined;
	await start({
		LOGIN_RATE_LIMIT_PER_WINDOW: '2',
		LOGIN_RATE_LIMIT_WINDOW_SECONDS: '60',
		AUTH_BASIC_ENABLED: 'true',
	});
	assertNoStore(await browserPage.goto(`${origin}/forgot-password`));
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
	assertNoStore(browserReset);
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
		422,
		'Recovery exhaustion must not block password verification',
	);
	assert.match(await browserLogin.text(), /These credentials do not match our records/);
	const jsonLogin = await browserPage.request.post(`${origin}/api/v1/auth/login`, {
		headers: apiHeaders,
		data: { email: limitEmail.toUpperCase(), password },
	});

	assert.equal(jsonLogin.status(), 422);
	assert.deepEqual(await jsonLogin.json(), {
		error: 'These credentials do not match our records.',
		code: 'invalid_credentials',
	});

	const refused =
		auth === 'cookie'
			? await requestBrowserLogin()
			: await browserPage.request.get(`${origin}/api/v1/auth/me`, {
					headers: { authorization: `Basic ${btoa(`${limitEmail}:${password}`)}` },
				});

	assert.equal(refused.status(), 429, 'Browser and API logins share the account budget');
	assert.equal(refused.headers()['retry-after'], '60');
	assert.deepEqual(errors, [], 'React documents must work without client JavaScript');
	supervisor.check();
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

	if (supervisor.retained.size) {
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

	supervisor.release();
}
throwFailures(failures, 'Server-rendered React verification and cleanup failed.');
console.log(
	`PASS server-rendered postgres/${tenancy}/${frontend}/${auth}${mfa ? '/mfa' : ''}: native forms, CSRF, cache policy, session guard, reload, logout, account state and confirmed cleanup`,
);
