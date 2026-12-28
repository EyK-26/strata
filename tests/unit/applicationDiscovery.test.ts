import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { applicationFiles } from '#bootstrap/application/files';
import {
	discover,
	type DiscoverOptions,
	misplacedDirectories,
	partitionListeners,
	snapshotRegistered,
} from '#bootstrap/discovery';
import type { Language } from '#core/language/translate';
import { withoutSecrets } from '#core/runtime/appEnv';

const source = (path: string) => JSON.stringify(join(import.meta.dir, '../../src', path));

const POLICY = `import { Policy } from ${source('core/auth/policy.ts')};\n`;

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function application(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'strata-application-discovery-'));

	roots.push(root);
	for (const [name, content] of Object.entries(files)) {
		await mkdir(dirname(join(root, name)), { recursive: true });
		await writeFile(join(root, name), content);
	}

	return root;
}

type Kind = Parameters<typeof discover>[0];

const values = async <K extends Kind>(kind: K, root: string, options?: DiscoverOptions) =>
	(await discover(kind, root, options)).map(({ value }) => value);

const locations = async (kind: Kind, root: string) =>
	(await discover(kind, root)).map(({ location }) => location);

/** A refusal of `kind` over `files`, whose message holds `message`. */
async function refuses(kind: Kind, files: Record<string, string>, message: string | RegExp) {
	const failure = await discover(kind, await application(files)).catch((error: unknown) => error);

	expect(failure).toMatchObject({ code: 'STRATA_BOOT_REFUSAL' });
	expect((failure as Error).message).toMatch(message);
}

const job = (name: string) =>
	`export default class { static jobName = ${JSON.stringify(name)}; async handle() {} }`;

test('a directory is read in lexical order, without tests, declarations and dot entries', async () => {
	const root = await application({
		'src/jobs/b.ts': `await Bun.sleep(1); ${job('b')}`,
		'src/jobs/a/nested.tsx': job('a'),
		'src/jobs/c.test.ts': 'throw new Error("a test is not discovered");',
		'src/jobs/c.spec.tsx': 'throw new Error("a spec is not discovered");',
		'src/jobs/c.d.ts': 'export declare const c: string;',
		'src/jobs/.hidden.ts': 'throw new Error("a dot file is not discovered");',
		'src/jobs/.cache/d.ts': 'throw new Error("a dot directory is not discovered");',
		'src/jobs/e.jsx': job('e'),
		'src/jobs/notes.md': 'not code',
	});

	expect(await locations('jobs', root)).toEqual([
		'src/jobs/a/nested.tsx',
		'src/jobs/b.ts',
		'src/jobs/e.jsx',
	]);
	expect(await values('jobs', await application({}))).toEqual([]);
});

test('a symbolic link is refused by name, in a directory and as a conventional file', async () => {
	const root = await application({ 'elsewhere.ts': 'export default () => {};' });

	await mkdir(join(root, 'src/jobs'), { recursive: true });
	await symlink(join(root, 'elsewhere.ts'), join(root, 'src/jobs/linked.ts'));
	await expect(discover('jobs', root)).rejects.toThrow('src/jobs/linked.ts: symbolic links');
	await symlink(join(root, 'elsewhere.ts'), join(root, 'src/schedule.ts'));
	await expect(discover('schedule', root)).rejects.toThrow('src/schedule.ts: symbolic links');
	await mkdir(join(root, 'src/modules'), { recursive: true });
	await symlink(join(root, 'src/jobs'), join(root, 'src/modules/linked'));
	await expect(discover('modules', root)).rejects.toThrow('src/modules/linked: symbolic links');
});

test('models are the model classes a file exports, once each, and a file without one warns', async () => {
	const root = await application({
		'src/models/Note.ts': `import { defineModel, field } from ${source('core/database/modelAuthoring.ts')};
export class Note extends defineModel({ table: 'notes', fields: { id: field.number() } }) {}
export const NOTE_LIMIT = 10;`,
		'src/models/index.ts': 'export { Note } from "./Note.ts";',
		'src/models/scopes.ts': 'export const SCOPE = 1;',
	});

	const warnings: string[] = [];

	const models = await values('models', root, { warn: (message) => warnings.push(message) });

	expect(models.map((model) => String(Reflect.get(model, 'name')))).toEqual(['Note']);
	expect(warnings).toEqual([
		'src/models/scopes.ts declares no model class, so it registers nothing.',
	]);
});

test('policies are the default exports of src/policies, once each', async () => {
	const root = await application({
		'src/policies/NotePolicy.ts': `${POLICY}export default class NotePolicy extends Policy {}
export class Ignored extends Policy {}`,
		'src/policies/index.ts': 'export { default } from "./NotePolicy.ts";',
	});

	expect((await values('policies', root)).map((policy) => policy.name)).toEqual(['NotePolicy']);
});

const DURABLE = "export default { name: 'mail', event: 'a.b', handle() {} };";

test.each<[string, Kind, Record<string, string>, string]>([
	[
		'a policy file without a default export',
		'policies',
		{ 'src/policies/A.ts': `${POLICY}export class APolicy extends Policy {}` },
		'src/policies/A.ts has no default export; write "export default class A extends Policy"',
	],
	[
		'a policy with constructor arguments',
		'policies',
		{
			'src/policies/A.ts': `${POLICY}export default class APolicy extends Policy {
	constructor(readonly repository: unknown) { super(); }
}`,
		},
		'src/policies/A.ts: APolicy takes constructor arguments',
	],
	[
		'one policy resource name twice',
		'policies',
		{
			'src/policies/A.ts': `${POLICY}export default class NotePolicy extends Policy {}`,
			'src/policies/B.ts': `${POLICY}export default class Other extends Policy { static resource = 'notes'; }`,
		},
		'Duplicate policy "notes" in src/policies/A.ts and src/policies/B.ts.',
	],
	[
		'a listener file without a listener',
		'listeners',
		{ 'src/listeners/a.ts': 'export default 1;' },
		'src/listeners/a.ts exports the wrong thing by default; write "export default defineEventListener(...)"',
	],
	[
		'a registrar callback as a listener',
		'listeners',
		{ 'src/listeners/a.ts': 'export default () => {};' },
		'src/listeners/a.ts exports the wrong thing by default',
	],
	[
		'listener declarations that are no arrays',
		'listeners',
		{ 'src/listeners/a.ts': 'export default { services: 1, modelEffects: [] };' },
		'src/listeners/a.ts exports the wrong thing by default',
	],
	[
		'a durable listener name twice',
		'listeners',
		{ 'src/listeners/a.ts': DURABLE, 'src/listeners/b.ts': DURABLE },
		'Duplicate durable listener "mail" in src/listeners/a.ts and src/listeners/b.ts.',
	],
	[
		'a helper in src/jobs',
		'jobs',
		{ 'src/jobs/helper.ts': 'export const helper = 1;' },
		'src/jobs/helper.ts exports no job; move a helper out of src/jobs.',
	],
	[
		'a job without a name',
		'jobs',
		{ 'src/jobs/a.ts': 'export default class { static jobName = " "; async handle() {} }' },
		'src/jobs/a.ts: a job is a class with a static jobName and a handle() method.',
	],
	[
		'a job without handle',
		'jobs',
		{ 'src/jobs/a.ts': 'export class A { static jobName = "a"; }' },
		'src/jobs/a.ts: a job is a class',
	],
	[
		'a wrapped job',
		'jobs',
		{
			'src/jobs/a.ts': 'class A { static jobName = "a"; async handle() {} } export default { A };',
		},
		'src/jobs/a.ts: a job is a class',
	],
	[
		'a job name twice',
		'jobs',
		{ 'src/jobs/a.ts': job('same'), 'src/jobs/b.ts': job('same') },
		'Duplicate job "same" in src/jobs/a.ts and src/jobs/b.ts.',
	],
	[
		'a directory that is a file',
		'jobs',
		{ 'src/jobs': 'not a directory' },
		'src/jobs cannot be read; it must be a directory.',
	],
	[
		'a schedule that is no function',
		'schedule',
		{ 'src/schedule.ts': 'export default 1;' },
		'src/schedule.ts exports the wrong thing by default; write "export default (schedule) => { ... }"',
	],
	[
		'a provider that is no service declaration',
		'providers',
		{ 'src/providers/a.ts': 'export default [{}];' },
		'src/providers/a.ts exports the wrong thing by default; write "export default service(...)"',
	],
	[
		'a module folder without an index',
		'modules',
		{ 'src/modules/a/routes.ts': '' },
		'src/modules/a has no index.ts.',
	],
	[
		'a module folder with two index files',
		'modules',
		{ 'src/modules/a/index.ts': '', 'src/modules/a/index.js': '' },
		'src/modules/a has 2 index files; keep one.',
	],
	[
		'a file directly in src/modules',
		'modules',
		{ 'src/modules/stray.ts': 'export default { name: "stray" };' },
		'src/modules/stray.ts is not in a module folder',
	],
	[
		'a module without a default export',
		'modules',
		{ 'src/modules/a/index.ts': 'export const a = 1;' },
		'src/modules/a/index.ts: exports no module',
	],
	[
		'a module without a name',
		'modules',
		{ 'src/modules/a/index.ts': 'export default { name: " " };' },
		'src/modules/a/index.ts: the module needs a name.',
	],
	[
		'a module with a bad route set',
		'modules',
		{ 'src/modules/a/index.ts': 'export default { name: "a", routes: {} };' },
		'src/modules/a/index.ts: "routes" must be what defineRoutes returns.',
	],
	[
		'a module with a bad schedule',
		'modules',
		{ 'src/modules/a/index.ts': 'export default { name: "a", schedule: 1 };' },
		'src/modules/a/index.ts: "schedule" must be a function.',
	],
	[
		'a module with a bad provider',
		'modules',
		{
			'src/modules/a/index.ts':
				'export default { name: "a", providers: [{ name: "x", boot: 1 }] };',
		},
		'src/modules/a/index.ts: application providers are made by service',
	],
	[
		'a module whose providers are no list',
		'modules',
		{ 'src/modules/a/index.ts': 'export default { name: "a", providers: 1 };' },
		'src/modules/a/index.ts: "providers" must be a list of services.',
	],
	[
		'one module name twice',
		'modules',
		{
			'src/modules/a/index.ts': 'export default { name: "same" };',
			'src/modules/b/index.ts': 'export default { name: "same" };',
		},
		'Duplicate module "same" in src/modules/a/index.ts and src/modules/b/index.ts.',
	],
])('%s is refused', async (_label, kind, files, message) => {
	await refuses(kind, files, message);
});

test.each([
	[
		'a policy that is no class',
		'export default { name: "a", policies: [1] };',
		'module "a": lists no class that extends Policy.',
	],
	[
		'a policy with constructor arguments',
		`${POLICY}class APolicy extends Policy { constructor(readonly repository: unknown) { super(); } }
export default { name: "a", policies: [APolicy] };`,
		'module "a": APolicy takes constructor arguments, but a policy is constructed without any.',
	],
	[
		'a listener that is none',
		'export default { name: "a", listeners: [1] };',
		'module "a": use defineModelListener, defineEventListener or defineDurableListener.',
	],
])(
	'what a module lists is checked like a file of its kind: %s',
	async (_label, module, message) => {
		const root = await application({ 'src/modules/a/index.ts': module });

		const failure = await applicationFiles(root, {}, undefined)
			.all({}, () => {}, [])
			.catch((error: unknown) => error);

		expect(failure).toMatchObject({ code: 'STRATA_BOOT_REFUSAL' });
		expect((failure as Error).message).toStartWith(message.slice(0, message.indexOf(':') + 1));
		expect((failure as Error).message).toContain(message.slice(message.indexOf(':') + 2));
	},
);

test('modules come one per folder, whatever the entry file', async () => {
	const root = await application({
		'src/modules/b/index.js': 'export default { name: "b" };',
		'src/modules/a/index.ts': 'export { a as default } from "./a.ts";',
		'src/modules/a/a.ts': 'export const a = { name: "a" };',
		'src/modules/README.md': 'not code',
		'src/modules/.draft/index.ts': 'throw new Error("a dot directory is not discovered");',
	});

	expect((await values('modules', root)).map(({ name }) => name)).toEqual(['a', 'b']);
});

test('listeners are default exports, in-process and durable ones told apart and copied', async () => {
	const root = await application({
		'src/listeners/durable.ts': DURABLE,
		'src/listeners/index.ts': 'export { default } from "./durable.ts";',
		'src/listeners/inProcess.ts': 'export default { services: [], modelEffects: [] };',
	});

	const { durable, inProcess } = partitionListeners(await values('listeners', root));

	expect(durable.map((listener) => listener.name)).toEqual(['mail']);
	expect(inProcess).toHaveLength(1);
	expect(Object.isFrozen(inProcess[0]?.services)).toBe(true);
});

const PROVIDERS = `import { service } from ${source('core/contracts/services.ts')};
import { createServiceToken } from ${source('core/contracts/token.ts')};
export default [service(createServiceToken('clock'), { create: () => 1 })];`;

test('providers are service declarations, one or a list, with application lifetime', async () => {
	const root = await application({ 'src/providers/clock.ts': PROVIDERS });

	expect(await values('providers', root)).toHaveLength(1);

	const { service } = await import('#core/contracts/services');

	const { createServiceToken } = await import('#core/contracts/token');

	const scoped = service(createServiceToken<number>('per.execution'), {
		lifetime: 'execution',
		create: () => 1,
	});

	await expect(discover('providers', root, { register: { providers: [scoped] } })).rejects.toThrow(
		'register.providers[0]: application service "per.execution" must have application lifetime.',
	);
	await expect(
		discover('providers', root, { register: { providers: [{} as never] } }),
	).rejects.toThrow('register.providers[0]: application providers are made by');
});

test('a registered list replaces the files, even when empty, and is checked the same', async () => {
	const root = await application({ 'src/jobs/a.ts': 'throw new Error("not read");' });

	expect(await values('jobs', root, { register: { jobs: [] } })).toEqual([]);
	await expect(
		discover('jobs', root, {
			register: { jobs: [{ name: 'same', create: () => null as never }] },
			taken: new Map([['same', 'the framework']]),
		}),
	).rejects.toThrow('Duplicate job "same" in the framework and register.jobs[0].');
});

test('the schedule comes from its conventional file', async () => {
	const root = await application({
		'src/schedule.ts': 'export default function schedule() {}',
	});

	expect((await values('schedule', root))[0]?.name).toBe('schedule');
	expect(await values('schedule', await application({}))).toEqual([]);
});

test('a directory that looks meant for a kind is reported', async () => {
	const root = await application({
		'src/Policies/a.ts': '',
		'src/policy/a.ts': '',
		'src/Models/a.ts': '',
		'src/job/a.ts': '',
		'src/services/a.ts': '',
		'src/models/a.ts': '',
	});

	expect(await misplacedDirectories(root)).toEqual([
		'src/Models is not read; move its files to src/models.',
		'src/Policies is not read; move its files to src/policies.',
		'src/job is not read; move its files to src/jobs.',
		'src/policy is not read; move its files to src/policies.',
	]);
});

test('registered lists are copied, so a later change cannot reach them', () => {
	const modules = [{ name: 'a' }];

	const register = snapshotRegistered({ modules });

	modules.push({ name: 'b' });
	expect(register.modules).toHaveLength(1);
	expect(Object.isFrozen(register.modules)).toBe(true);
	expect(Object.isFrozen(register)).toBe(true);
});

test.each([
	[
		'a syntax error',
		'export default class A {\n  b( {\n}\n',
		/^Cannot load src\/policies\/A\.ts:3:\d+: Expected/,
	],
	[
		'a throw at import',
		'throw new Error("tickets are not configured");',
		/^Cannot load src\/policies\/A\.ts: tickets are not configured$/,
	],
	[
		'an import of an export that does not exist',
		'import { nothing } from "./B.ts";\nexport default nothing;',
		/src\/policies\/A\.ts: Export named 'nothing' not found/,
	],
	[
		'an import of a file that does not exist',
		'import "./gone.ts";',
		/src\/policies\/A\.ts: Cannot find module '\.\/gone\.ts'/,
	],
	[
		'a throw of a URL with its password',
		'throw new Error("no route to postgres://app:hunter2secret@db/app");',
		/no route to postgres:\/\/app:\[redacted\]@db\/app$/,
	],
])('a file with %s is refused with the file and the reason', async (_label, content, message) => {
	await refuses(
		'policies',
		{
			'src/policies/A.ts': content,
			'src/policies/B.ts': `${POLICY}export default class BPolicy extends Policy {}`,
		},
		message,
	);
});

test("a load failure quoting one of the environment's secrets leaves it out everywhere", async () => {
	const root = await application({
		'src/jobs/a.ts':
			'const pepper = ["pepper", "value", "0123456789"].join("-"); throw new Error("cannot sign with " + pepper);',
	});

	const failure = await discover('jobs', root, {
		environment: { TOKEN_HASH_PEPPER: 'pepper-value-0123456789' },
	}).catch((error: unknown) => error);

	expect(Bun.inspect(failure)).not.toContain('pepper-value-0123456789');
	expect((failure as Error).message).toBe('Cannot load src/jobs/a.ts: cannot sign with [redacted]');
});

test('secrets of the environment are cut from a text', () => {
	const env = { SESSION_SECRET: 'sssssssssssssssssssss', APP_URL: 'http://app.example', KEY: 'ab' };

	expect(withoutSecrets('sssssssssssssssssssss at http://app.example about ab', env)).toBe(
		'[redacted] at http://app.example about ab',
	);
});

test('a secret that starts another one is cut after it, in either order', () => {
	const short = ['A_SECRET', 'abcdef'] as const;

	const long = ['B_SECRET', 'abcdef-second'] as const;

	for (const order of [
		[short, long],
		[long, short],
	]) {
		expect(withoutSecrets('abcdef-second and abcdef', Object.fromEntries(order))).toBe(
			'[redacted] and [redacted]',
		);
	}
});

test.each(['@', ':', '/', '#', '%'])(
	'a password holding "%s" is cut whole, raw or encoded',
	(mark) => {
		const password = `first${mark}second-part`;

		const env = { POSTGRES_PASSWORD: password };

		for (const written of [password, encodeURIComponent(password)]) {
			const safe = withoutSecrets(`connect postgres://app:${written}@db/shop failed`, env);

			expect(safe).toBe('connect postgres://app:[redacted]@db/shop failed');
		}
	},
);

test('a URL password with a raw "@" is cut whole although no setting holds it', () => {
	expect(withoutSecrets('postgres://app:first@second@db/shop', {})).toBe(
		'postgres://app:[redacted]@db/shop',
	);
});

const LANGUAGE = `export default { Home: 'Start', 'Order :number': 'Bestellung :number' };`;

test('a language is the default export of a file named by its tag', async () => {
	const root = await application({
		'src/lang/de.ts': LANGUAGE,
		'src/lang/en.ts': "export default { Home: 'Start page' };",
		'src/lang/pt-BR.ts': 'export default {};',
		'src/lang/de.test.ts': 'throw new Error("a test is not discovered");',
	});

	const found = await values('languages', root);

	expect(found).toEqual([
		{ tag: 'de', messages: { Home: 'Start', 'Order :number': 'Bestellung :number' } },
		{ tag: 'en', messages: { Home: 'Start page' } },
		{ tag: 'pt-BR', messages: {} },
	]);
	expect(Object.isFrozen(found[0])).toBe(true);
	expect(Object.isFrozen(found[0]?.messages)).toBe(true);
	expect(await values('languages', await application({}))).toEqual([]);
});

test.each([
	[
		'src/lang/de.ts',
		'export const de = {};',
		'has no default export; write "export default { ... } satisfies Messages"',
	],
	['src/lang/de.ts', "export default 'Start';", 'exports the wrong thing by default'],
	[
		'src/lang/de.ts',
		"export default new Map([['Home', 'Start']]);",
		'the messages are an object of strings',
	],
	['src/lang/german/de.ts', LANGUAGE, 'src/lang/german/de.ts is in a folder'],
	['src/lang/pt-br.ts', LANGUAGE, 'name the file by its language tag, such as de.ts or pt-BR.ts.'],
	['src/lang/de_DE.ts', LANGUAGE, 'name the file by its language tag'],
	['src/lang/cz.ts', LANGUAGE, 'name the file by its language tag'],
	['src/lang/index.ts', LANGUAGE, 'name the file by its language tag'],
	[
		'src/lang/de.ts',
		"export default { Home: 'Start', Back: 3 };",
		'the message for "Back" is not a string.',
	],
	[
		'src/lang/de.ts',
		"export default { ':field is required.': ':feld fehlt.' };",
		'the message for ":field is required." has ":feld", which the English text lacks.',
	],
	[
		'src/lang/de.ts',
		"export default { 'Within :days days': 'In :daysTagen' };",
		'has ":daysTagen", which the English text lacks.',
	],
])('the language file %s with %j is refused', async (path, content, message) => {
	const failure = await discover('languages', await application({ [path]: content })).catch(
		(error: unknown) => error,
	);

	expect(failure).toMatchObject({ code: 'STRATA_BOOT_REFUSAL' });
	expect((failure as Error).message).toContain(message);
});

test.each(['cs', 'en-GB', 'zh-Hant', 'sr-Latn-RS', 'es-419', 'fil', 'gsw'])(
	'the language file %s.ts is accepted',
	async (tag) => {
		const root = await application({ [`src/lang/${tag}.ts`]: LANGUAGE });

		expect(await values('languages', root)).toMatchObject([{ tag }]);
	},
);

test('a translation may leave a placeholder out, and may add a colon where there is none', async () => {
	const root = await application({
		'src/lang/de.ts': "export default { ':field is required.': 'Fehlt.', Time: '10:am' };",
	});

	expect(await values('languages', root)).toHaveLength(1);
});

test('a registered language is checked the same, and no two share a tag', async () => {
	const root = await application({});

	const german = { tag: 'de', messages: {} };

	const register = (languages: unknown[]) => ({
		register: { languages: languages as Language[] },
	});

	expect(await values('languages', root, register([german]))).toEqual([german]);
	await expect(discover('languages', root, register(['de']))).rejects.toThrow(
		'register.languages[0]: a language is { tag, messages }',
	);
	await expect(discover('languages', root, register([{ messages: {} }]))).rejects.toThrow(
		'name the file by its language tag',
	);
	await expect(discover('languages', root, register([german, { ...german }]))).rejects.toThrow(
		'Duplicate language "de" in register.languages[0] and register.languages[1].',
	);
});
