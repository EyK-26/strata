import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseCommandLine } from '#cli/commandArguments';
import { COMMAND_DEFINITIONS, commandDefinition, commandRegistry } from '#cli/commandDefinitions';
import { provisionAdmin } from '#cli/commands/accounts';
import type { StrataAppConfig } from '#cli/types';

import { commandInput, runCommandLine } from '../../helpers/commandLine';
import { writeFakeApplication } from '../../helpers/fakeApplication';

import { captureConsole, repoRoot } from './helpers';

/** The names of the commands that run in `app`. */
const runnable = (app: StrataAppConfig): string[] =>
	Object.entries(commandRegistry(app))
		.filter(([name, definition]) => definition.load && !name.startsWith('make:'))
		.map(([name]) => name)
		.sort();

test('each command name is defined once, so no definition hides another', () => {
	const names = COMMAND_DEFINITIONS.map(({ name }) => name);

	expect(new Set(names).size).toBe(names.length);
	expect(commandDefinition('make:model')?.description).toContain('model');
	expect(commandDefinition('custom:command')).toBeUndefined();
});

test('every command, argument and option is described, and every example is accepted', () => {
	for (const definition of COMMAND_DEFINITIONS) {
		const { name, description, examples = [], guide } = definition;

		expect(description, name).toMatch(/^[^\n]{10,70}$/);
		expect(examples.length, name).toBeGreaterThan(0);
		expect(examples.length, name).toBeLessThanOrEqual(3);

		for (const argument of definition.arguments ?? []) {
			expect(argument.description.trim(), `${name} ${argument.name}`).not.toBe('');
		}

		for (const [option, details] of Object.entries(definition.options ?? {})) {
			expect(details.description.trim(), `${name} --${option}`).not.toBe('');
		}

		if (guide) {
			expect(existsSync(join(repoRoot, 'docs', guide)), `${name} ${guide}`).toBe(true);
		}

		for (const example of examples) {
			const words = (example.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replaceAll('"', ''));

			expect(words.slice(0, 3), example).toEqual(['bun', 'strata', name]);
			expect(() => parseCommandLine(name, definition, words.slice(3))).not.toThrow();
		}
	}
});

test('strata.config.ts entries register the commands that need them', () => {
	const root = '/app';

	const withoutApplication = ['build', 'env:init', 'install', 'run'];

	expect(runnable({ root })).toEqual(withoutApplication);
	expect(runnable({ root, application: '' })).toEqual(withoutApplication);
	expect(runnable({ root, application: '/app/commands.ts' })).toEqual([
		'about',
		'auth:provision-admin',
		'auth:reset-mfa',
		'build',
		'config:show',
		'db:seed',
		'db:show',
		'db:table',
		'dev',
		'doctor',
		'down',
		'encryption:rotate',
		'env:init',
		'event:list',
		'install',
		'migrate',
		'migrate:fresh',
		'migrate:rollback',
		'migrate:status',
		'model:check',
		'model:show',
		'model:sync',
		'openapi:check',
		'openapi:generate',
		'outbox:failed',
		'outbox:forget',
		'outbox:retry',
		'outbox:work',
		'policy:list',
		'prune',
		'queue:failed',
		'queue:flush-failed',
		'queue:flush-quarantined',
		'queue:forget-quarantined',
		'queue:monitor',
		'queue:quarantined',
		'queue:recover-quarantined',
		'queue:retry',
		'queue:work',
		'route:list',
		'route:show',
		'run',
		'schedule:list',
		'schedule:run',
		'secrets:check',
		'start',
		'test',
		'tinker',
		'up',
		'workspace:create',
	]);
});

test('the migration and account commands need what defineApplication returns', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-definitions-'));

	const application = join(root, 'src/app.ts');

	try {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(application, 'export default { unrelated: 1 };');

		for (const [name, args] of [
			['migrate', []],
			['migrate:status', []],
			['migrate:rollback', ['--force']],
			['migrate:fresh', []],
			['auth:provision-admin', ['--password-stdin', '--email=a@b.test', '--name=A']],
			['encryption:rotate', []],
		] as const) {
			await expect(runCommandLine({ root, application }, name, ...args)).rejects.toThrow(
				'Expected the value of defineApplication(). Export it by default from src/app.ts.',
			);
		}
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test('the account commands report what the application did and refuse what it lacks', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-account-commands-'));

	const application = join(root, 'commands.ts');

	const output = captureConsole();

	try {
		await writeFile(
			application,
			`const calls = [];
let rotated = [undefined, 3];
export const accountCommands = {
	workspaceRequired: false,
	async provisionInitialAdmin(admin, environment) {
		calls.push({ admin, frozen: Object.isFrozen(environment) });
	},
};
export async function rotateEncryption() {
	return rotated.shift();
}
export { calls };
`,
		);
		const app = { root, application: await writeFakeApplication(root, 'commands.ts') };

		const input = (async function* () {
			yield new TextEncoder().encode('Provision!Password123\n');
		})();

		const provision = commandInput('auth:provision-admin', [
			'--email',
			'admin@example.test',
			'--name',
			'Admin',
			'--password-stdin',
		]);

		await provisionAdmin(app, provision, input);
		const { calls } = await import(application);

		expect(calls).toEqual([
			{
				admin: { email: 'admin@example.test', name: 'Admin', password: 'Provision!Password123' },
				frozen: true,
			},
		]);
		await runCommandLine(app, 'encryption:rotate');
		await runCommandLine(app, 'encryption:rotate');
		expect(output.logs).toEqual([
			'Initial admin provisioned. Complete email verification and MFA through the application.',
			'Nothing to rotate: nothing is encrypted.',
			'Encryption rotation complete: 3 value(s) rewritten, audit passed.',
		]);

		// Its own root: a module is loaded once per path.
		const other = join(root, 'rotation-only');

		const rotationOnly = join(other, 'rotationOnly.ts');

		await mkdir(other);

		await writeFile(rotationOnly, 'export const accountCommands = { workspaceRequired: false };');
		// Refused before the password is read: the input is never consumed.
		const unread: AsyncIterable<Uint8Array> = {
			[Symbol.asyncIterator]() {
				throw new Error('the password must not be read');
			},
		};

		await expect(
			provisionAdmin(
				{ root: other, application: await writeFakeApplication(other, 'rotationOnly.ts') },
				provision,
				unread,
			),
		).rejects.toThrow(
			'This application does not provision an initial admin: it needs email verification, MFA and the initial_admin_provisioning migration.',
		);
	} finally {
		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});
