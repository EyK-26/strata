import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	parseCommandArguments,
	validateCommandArguments,
} from '../../../packages/strata-cli/src/commandArguments';
import {
	cliCommands,
	COMMAND_DEFINITIONS,
	commandDefinition,
} from '../../../packages/strata-cli/src/commandDefinitions';
import { provisionAdminCommand } from '../../../packages/strata-cli/src/commands/accounts';

import { writeFakeApplication } from './fakeApplication';
import { captureConsole, repoRoot } from './helpers';

async function run(
	commands: ReturnType<typeof cliCommands>,
	name: string,
	...args: string[]
): Promise<void> {
	const load = commands[name];

	if (!load) {
		throw new Error(`${name} is not registered`);
	}

	await (
		await load()
	)(...args);
}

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
			const parsed = parseCommandArguments(words.slice(3), definition);

			expect(() =>
				validateCommandArguments(name, definition, parsed.args, parsed.literalArgs.length, {
					APP_ENV: 'local',
				}),
			).not.toThrow();
		}
	}
});

test('strata.config.ts entries register the commands that need them', () => {
	const root = '/app';

	const withoutApplication = [
		'build',
		'dev',
		'env:init',
		'install',
		'run',
		'secrets:check',
		'start',
	];

	expect(Object.keys(cliCommands({ root })).sort()).toEqual(withoutApplication);
	expect(Object.keys(cliCommands({ root, application: '' })).sort()).toEqual(withoutApplication);
	expect(Object.keys(cliCommands({ root, application: '/app/createApp.ts' })).sort()).toEqual([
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
		'policy:list',
		'queue:monitor',
		'route:list',
		'route:show',
		'run',
		'secrets:check',
		'start',
		'test',
		'tinker',
		'up',
		'workspace:create',
	]);
});

test('the CLI handlers pass their arguments to the commands they wrap', async () => {
	const commands = cliCommands({ root: '/app', application: '/app/createApp.ts' });

	await expect(run(commands, 'dev')).rejects.toThrow('No src/app.ts here.');
	await expect(run(commands, 'dev', '--seed')).rejects.toThrow(
		'dev supports only --migrate and --no-typecheck.',
	);
	await expect(run(commands, 'start')).rejects.toThrow('No src/app.ts here.');
	await expect(run(commands, 'start', '--seed')).rejects.toThrow('start supports only --migrate.');
	await expect(run(commands, 'run')).rejects.toThrow('run requires a file path.');
	await expect(run(commands, 'migrate:fresh', '--force')).rejects.toThrow(
		'migrate:fresh supports only --seed and --test.',
	);
	await expect(run(commands, 'migrate:status', 'extra')).rejects.toThrow(
		'migrate:status supports --json, --check and --test.',
	);
	await expect(run(commands, 'migrate:rollback', '--seed')).rejects.toThrow(
		'migrate:rollback supports --force, --test and --step <count>.',
	);
	await expect(run(commands, 'env:init', 'extra')).rejects.toThrow('env:init takes no arguments.');
});

test('the migration and account commands need what defineApplication returns', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-command-definitions-'));

	const application = join(root, 'src/app.ts');

	try {
		await mkdir(join(root, 'src'), { recursive: true });
		await writeFile(application, 'export default { unrelated: 1 };');

		const commands = cliCommands({ root, application });

		for (const [name, args] of [
			['migrate', []],
			['migrate:status', []],
			['migrate:rollback', ['--force']],
			['migrate:fresh', []],
			['auth:provision-admin', []],
			['encryption:rotate', []],
		] as const) {
			await expect(run(commands, name, ...args)).rejects.toThrow(
				'Expected the value of defineApplication(). Export it by default from src/app.ts.',
			);
		}
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test('the account commands report what the application did and refuse what it lacks', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-account-commands-'));

	const application = join(root, 'createApp.ts');

	const output = captureConsole();

	try {
		await writeFile(
			application,
			`const calls = [];
let rotated = [undefined, 3];
export const accountCommands = {
	tenantRequired: false,
	async provisionInitialAdmin(admin, environment) {
		calls.push({ admin, frozen: Object.isFrozen(environment) });
	},
	async rotateEncryption() {
		return rotated.shift();
	},
};
export { calls };
`,
		);
		const app = { root, application: await writeFakeApplication(root, 'createApp.ts') };

		const input = (async function* () {
			yield new TextEncoder().encode('Provision!Password123\n');
		})();

		await provisionAdminCommand(
			app,
			['--email', 'admin@example.test', '--name', 'Admin', '--password-stdin'],
			input,
		);
		const { calls } = await import(application);

		expect(calls).toEqual([
			{
				admin: { email: 'admin@example.test', name: 'Admin', password: 'Provision!Password123' },
				frozen: true,
			},
		]);
		const commands = cliCommands(app);

		await run(commands, 'encryption:rotate');
		await run(commands, 'encryption:rotate');
		expect(output.logs).toEqual([
			'Initial admin provisioned. Complete email verification and MFA through the application.',
			'Nothing to rotate: no account field is encrypted.',
			'Encryption rotation complete: 3 user(s) rewritten, audit passed.',
		]);

		// Its own root: a module is loaded once per path.
		const other = join(root, 'rotation-only');

		const rotationOnly = join(other, 'rotationOnly.ts');

		await mkdir(other);

		await writeFile(
			rotationOnly,
			'export const accountCommands = { tenantRequired: false, rotateEncryption: async () => 0 };',
		);
		// Refused before the password is read: the input is never consumed.
		const unread: AsyncIterable<Uint8Array> = {
			[Symbol.asyncIterator]() {
				throw new Error('the password must not be read');
			},
		};

		await expect(
			provisionAdminCommand(
				{ root: other, application: await writeFakeApplication(other, 'rotationOnly.ts') },
				['--email', 'admin@example.test', '--name', 'Admin', '--password-stdin'],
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
