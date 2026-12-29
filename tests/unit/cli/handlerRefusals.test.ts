import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COMMAND_DEFINITIONS } from '#cli/commandDefinitions';
import { runInitialAdminCommand } from '#cli/initialAdmin';

import { runCommandLine } from '../../helpers/commandLine';
import { commandsOver } from '../../helpers/operatorCommands';

let root: string;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'strata-handlers-'));
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

test('every command of the table loads the function that runs it', async () => {
	for (const { name, load } of COMMAND_DEFINITIONS) {
		if (load) {
			expect([name, typeof (await load())]).toEqual([name, 'function']);
		}
	}
});

test.each<string[]>([
	['queue:quarantined'],
	['queue:forget-quarantined', 'default:abc'],
	['queue:flush-quarantined', '--force'],
])('%s needs the address of the queue', async (...line) => {
	const [name = '', ...argv] = line;

	const run = commandsOver(() => {
		throw new Error('must not boot');
	}, {});

	await expect(run(name, ...argv)).rejects.toThrow('REDIS_URL');
});

test.each<string[]>([
	['queue:recover-quarantined', '--force'],
	['queue:failed'],
	['queue:retry', '1'],
	['queue:retry', 'all'],
	['queue:flush-failed', '--force'],
	['outbox:failed'],
	['prune'],
])('%s fails where the application file is missing', async (...line) => {
	const [name = '', ...argv] = line;

	const app = { root, application: join(root, 'src/app.ts') };

	await expect(runCommandLine(app, name, ...argv)).rejects.toThrow('src/app.ts');
});

test('make:listener takes a dotted event name', async () => {
	await expect(
		runCommandLine({ root }, 'make:listener', 'Receipt', '--event', 'placed'),
	).rejects.toThrow('a dotted name such as invoice.paid');
});

test('an application without workspaces takes no workspace for its first administrator', async () => {
	await expect(
		runInitialAdminCommand(
			{ email: 'admin@example.test', name: 'Admin', workspace: '1' },
			{ workspaceRequired: false, provision: async () => undefined },
		),
	).rejects.toThrow('does not accept a workspace option');
});

test('the password of the first administrator is read from a pipe, not a terminal', async () => {
	const terminal = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

	Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

	try {
		await expect(
			runInitialAdminCommand(
				{ email: 'admin@example.test', name: 'Admin' },
				{ workspaceRequired: false, provision: async () => undefined },
			),
		).rejects.toThrow('interactive terminal input is refused');
	} finally {
		if (terminal) {
			Object.defineProperty(process.stdin, 'isTTY', terminal);
		} else {
			Reflect.deleteProperty(process.stdin, 'isTTY');
		}
	}
});

test('queue:forget-quarantined refuses an empty id before it connects', async () => {
	await expect(runCommandLine({ root }, 'queue:forget-quarantined', '')).rejects.toThrow(
		'queue:forget-quarantined requires <id>.',
	);
});
