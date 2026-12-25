import { afterEach, expect, test } from 'bun:test';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	initEnvironmentFile,
	withFreshSecrets,
} from '../../../packages/strata-cli/src/environmentFile';
import { runCli } from '../../../packages/strata-cli/src/runCli';

import { captureConsole } from './helpers';

const EXAMPLE = [
	'APP_NAME=demo',
	'# A comment that stays',
	'SESSION_SECRET=dev-session-secret-change-me-please-32ch',
	'TOKEN_HASH_PEPPER=dev-token-pepper-change-me-please-32ch',
	'KMS_ENCRYPTION_KEYRING=',
	'MAIL_DRIVER=log',
	'',
].join('\n');

const roots: string[] = [];

async function app(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'strata-env-init-'));

	roots.push(root);
	for (const [name, content] of Object.entries(files)) {
		await writeFile(join(root, name), content);
	}

	return root;
}

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function setting(content: string, key: string): string | undefined {
	return content.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1];
}

function bunEnvironment(root: string, keys: string[]): Record<string, string> {
	const child = Bun.spawnSync(
		[
			process.execPath,
			'--env-file=.env',
			'-e',
			`console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, Bun.env[key]]))))`,
		],
		{ cwd: root, env: {}, stdout: 'pipe', stderr: 'pipe' },
	);

	expect({ status: child.exitCode, errors: child.stderr.toString() }).toEqual({
		status: 0,
		errors: '',
	});

	return JSON.parse(child.stdout.toString());
}

test('a fresh clone gets a private .env with new secrets and the example settings', async () => {
	const root = await app({ '.env.example': EXAMPLE });

	expect(initEnvironmentFile(root)).toEqual({
		created: true,
		added: [
			'APP_NAME',
			'SESSION_SECRET',
			'TOKEN_HASH_PEPPER',
			'KMS_ENCRYPTION_KEYRING',
			'MAIL_DRIVER',
		],
	});

	const env = await readFile(join(root, '.env'), 'utf8');

	expect((await stat(join(root, '.env'))).mode & 0o777).toBe(0o600);
	expect(env).toContain('# A comment that stays');
	expect(setting(env, 'APP_NAME')).toBe('demo');
	expect(setting(env, 'MAIL_DRIVER')).toBe('log');
	expect(setting(env, 'SESSION_SECRET')).toMatch(/^[0-9a-f]{64}$/);
	expect(setting(env, 'TOKEN_HASH_PEPPER')).toMatch(/^[0-9a-f]{64}$/);
	expect(setting(env, 'TOKEN_HASH_PEPPER')).not.toBe(setting(env, 'SESSION_SECRET'));

	const keyring = JSON.parse(setting(env, 'KMS_ENCRYPTION_KEYRING') ?? '');

	expect(keyring).toMatchObject({ version: 2, activeKeyId: 'local' });
	expect(keyring.encryptionKeys.local).toMatch(/^[0-9a-f]{64}$/);
	expect(keyring.lookupKey).toMatch(/^[0-9a-f]{64}$/);

	// Each run, and each developer, gets different values.
	expect(setting(withFreshSecrets(EXAMPLE), 'SESSION_SECRET')).not.toBe(
		setting(env, 'SESSION_SECRET'),
	);
});

test('an existing .env keeps every line; only the keys it lacks are appended', async () => {
	const existing = 'APP_NAME=mine\nSESSION_SECRET=keep-this-secret\n# KMS_ENCRYPTION_KEYRING=';

	const root = await app({ '.env.example': EXAMPLE, '.env': existing });

	expect(initEnvironmentFile(root)).toEqual({
		created: false,
		added: ['TOKEN_HASH_PEPPER', 'KMS_ENCRYPTION_KEYRING', 'MAIL_DRIVER'],
	});

	const env = await readFile(join(root, '.env'), 'utf8');

	expect(env.startsWith(`${existing}\n# Added from .env.example\n`)).toBe(true);
	expect(setting(env, 'APP_NAME')).toBe('mine');
	expect(setting(env, 'SESSION_SECRET')).toBe('keep-this-secret');
	expect(setting(env, 'TOKEN_HASH_PEPPER')).toMatch(/^[0-9a-f]{64}$/);
	expect(setting(env, 'MAIL_DRIVER')).toBe('log');

	// A second run has nothing to add and changes nothing.
	expect(initEnvironmentFile(root)).toEqual({ created: false, added: [] });
	expect(await readFile(join(root, '.env'), 'utf8')).toBe(env);
});

test('strata env:init is a registered command that needs .env.example and takes no arguments', async () => {
	const empty = await app({});

	const root = await app({ '.env.example': EXAMPLE });

	const output = captureConsole();

	try {
		expect(await runCli({ cwd: empty, exitProcess: false, argv: ['env:init'] })).toBe(1);
		expect(output.errors.join('\n')).toContain('No .env.example');
		expect(await runCli({ cwd: root, exitProcess: false, argv: ['env:init', 'x'] })).toBe(1);
		expect(await runCli({ cwd: root, exitProcess: false, argv: ['env:init'] })).toBe(0);
		expect(await runCli({ cwd: root, exitProcess: false, argv: ['env:init'] })).toBe(0);
		await writeFile(join(root, '.env.example'), `${EXAMPLE}NEW_SETTING=1\n`);
		expect(await runCli({ cwd: root, exitProcess: false, argv: ['env:init'] })).toBe(0);
	} finally {
		output.restore();
	}

	expect(output.logs).toEqual([
		'Created .env from .env.example with fresh local secrets. Production needs its own values.',
		'.env already sets every key in .env.example; nothing changed.',
		'Added to .env from .env.example: NEW_SETTING. Existing settings were left unchanged.',
	]);
});

test('env:init preserves spaced assignments and refuses duplicates', async () => {
	const current = ' export SESSION_SECRET = mine\n  APP_NAME=shop\n';

	const root = await app({ '.env.example': EXAMPLE, '.env': current });

	const { added } = initEnvironmentFile(root);

	expect(added).not.toContain('SESSION_SECRET');
	expect(added).not.toContain('APP_NAME');
	expect((await readFile(join(root, '.env'), 'utf8')).startsWith(current)).toBe(true);
	const duplicate = `${current}SESSION_SECRET=other\n`;

	await writeFile(join(root, '.env'), duplicate);
	expect(() => initEnvironmentFile(root)).toThrow('Duplicate environment setting: SESSION_SECRET');
	expect(await readFile(join(root, '.env'), 'utf8')).toBe(duplicate);
});

test.each(['APP_NAME=shop', 'APP_NAME = shop', 'export APP_NAME=shop', '  APP_NAME=shop'])(
	'env:init preserves the Bun assignment %s',
	async (assignment) => {
		const root = await app({ '.env.example': EXAMPLE, '.env': assignment });

		const before = bunEnvironment(root, ['APP_NAME']);

		expect(before).toEqual({ APP_NAME: 'shop' });
		expect(initEnvironmentFile(root).added).not.toContain('APP_NAME');
		expect((await readFile(join(root, '.env'), 'utf8')).startsWith(`${assignment}\n`)).toBe(true);
		expect(bunEnvironment(root, ['APP_NAME'])).toEqual(before);
	},
);

test('env:init preserves Bun multiline settings and appends complete missing assignments', async () => {
	const current = [
		'\uFEFF# MAIL_DRIVER=comment',
		'DESCRIPTION="first \\"quoted\\" line',
		'APP_NAME=inside a double quote',
		'SESSION_SECRET=inside a double quote" # description comment',
		"export SESSION_SECRET = 'developer secret # literal'",
		"KMS_ENCRYPTION_KEYRING = '{",
		'  "developer": "keyring"',
		"}'",
		'TOKEN_HASH_PEPPER=',
		'custom.setting: developer',
	].join('\r\n');

	const example = [
		EXAMPLE,
		'NEW_BLANK= # deliberately unset',
		'NEW_BANNER=`top',
		'SESSION_SECRET=inside a backtick',
		'APP_NAME=inside a backtick',
		'bottom` # banner comment',
		'custom.setting: example',
	].join('\r\n');

	const root = await app({ '.env.example': example, '.env': current });

	const persistent = [
		'DESCRIPTION',
		'SESSION_SECRET',
		'KMS_ENCRYPTION_KEYRING',
		'TOKEN_HASH_PEPPER',
		'custom.setting',
	];

	const before = bunEnvironment(root, persistent);

	expect(before).toMatchObject({
		DESCRIPTION: expect.stringContaining('APP_NAME=inside a double quote'),
		SESSION_SECRET: 'developer secret # literal',
		KMS_ENCRYPTION_KEYRING: '{\n  "developer": "keyring"\n}',
		TOKEN_HASH_PEPPER: '',
		'custom.setting': 'developer',
	});
	expect(initEnvironmentFile(root)).toEqual({
		created: false,
		added: ['APP_NAME', 'MAIL_DRIVER', 'NEW_BLANK', 'NEW_BANNER'],
	});
	const initialized = await readFile(join(root, '.env'), 'utf8');

	expect(initialized.startsWith(`${current}\r\n# Added from .env.example\r\n`)).toBe(true);
	expect(
		bunEnvironment(root, [...persistent, 'APP_NAME', 'MAIL_DRIVER', 'NEW_BLANK', 'NEW_BANNER']),
	).toEqual({
		...before,
		APP_NAME: 'demo',
		MAIL_DRIVER: 'log',
		NEW_BLANK: '',
		NEW_BANNER: 'top\nSESSION_SECRET=inside a backtick\nAPP_NAME=inside a backtick\nbottom',
	});
	expect(initEnvironmentFile(root)).toEqual({ created: false, added: [] });
	expect(await readFile(join(root, '.env'), 'utf8')).toBe(initialized);
});

test('a fresh environment replaces complete multiline placeholders and keeps their comments', async () => {
	const example = [
		'\uFEFFexport SESSION_SECRET = "example',
		'APP_NAME=inside a secret" # keep this comment',
		"KMS_ENCRYPTION_KEYRING='first",
		"last' # keep the keyring comment",
		'APP_NAME=shop',
	].join('\r\n');

	const root = await app({ '.env.example': example });

	expect(initEnvironmentFile(root)).toEqual({
		created: true,
		added: ['SESSION_SECRET', 'KMS_ENCRYPTION_KEYRING', 'APP_NAME'],
	});
	const { SESSION_SECRET, KMS_ENCRYPTION_KEYRING, APP_NAME } = bunEnvironment(root, [
		'SESSION_SECRET',
		'KMS_ENCRYPTION_KEYRING',
		'APP_NAME',
	]);

	expect(SESSION_SECRET).toMatch(/^[a-f0-9]{64}$/);
	expect(KMS_ENCRYPTION_KEYRING).toContain('"activeKeyId":"local"');
	expect(APP_NAME).toBe('shop');
	expect(await readFile(join(root, '.env'), 'utf8')).toBe(
		`\uFEFF# keep this comment\r\nSESSION_SECRET=${SESSION_SECRET}\r\n# keep the keyring comment\r\nKMS_ENCRYPTION_KEYRING=${KMS_ENCRYPTION_KEYRING}\r\nAPP_NAME=shop`,
	);
});

test('env:init rejects duplicate assignments in an example before creating .env', async () => {
	const root = await app({ '.env.example': `${EXAMPLE} export APP_NAME=duplicate` });

	expect(() => initEnvironmentFile(root)).toThrow('Duplicate environment setting: APP_NAME');
	await expect(access(join(root, '.env'))).rejects.toMatchObject({ code: 'ENOENT' });
});
