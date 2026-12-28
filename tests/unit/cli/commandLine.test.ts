/** What one command line means to the definition of its command, and how it is refused. */
import { expect, test } from 'bun:test';

import { parseCommandLine } from '#cli/commandArguments';
import { commandDefinition } from '#cli/commandDefinitions';

function read(line: string) {
	const [command = '', ...argv] = line.split(' ');

	const contract = commandDefinition(command);

	if (!contract) {
		throw new Error(`${command} is not defined`);
	}

	try {
		const { args, options, rest, help } = parseCommandLine(command, contract, argv);

		if (help) {
			return 'help';
		}

		return JSON.parse(JSON.stringify({ args, options, ...(rest.length ? { rest } : {}) }));
	} catch (error) {
		return error instanceof Error ? error.message.split('\n', 1)[0] : error;
	}
}

const accepted = (
	args: Record<string, string> = {},
	options: Record<string, string | boolean> = {},
	rest?: string[],
) => ({ args, options, ...(rest ? { rest } : {}) });

test.each([
	['route:list', accepted()],
	['route:list --path /api --json', accepted({}, { path: '/api', json: true })],
	['route:list --path=/api', accepted({}, { path: '/api' })],
	['route:list --path', 'Missing value for route:list option --path.'],
	['route:list --path --json', 'Missing value for route:list option --path.'],
	['route:list --path=', 'Missing value for route:list option --path.'],
	['route:list --pth /api', 'Unknown option for route:list: --pth. Did you mean --path?'],
	['route:list extra', 'route:list received too many arguments.'],
	['route:show', 'route:show requires <route>.'],
	['route:show api.projects.show', accepted({ route: 'api.projects.show' })],
	['route:show a b', 'route:show received too many arguments.'],
	['down --retry 120', accepted({}, { retry: '120' })],
	['down --retry -1', accepted({}, { retry: '-1' })],
	['down --retry 1 --retry 2', 'down option --retry was given more than once.'],
	[
		'db:seed Sales/Demo --workspace 1',
		accepted({ 'Group/Name': 'Sales/Demo' }, { workspace: '1' }),
	],
	['db:seed a b', 'db:seed received too many arguments.'],
	['migrate --seed=1', 'migrate option --seed does not take a value; pass --seed on its own.'],
	['queue:flush-failed', 'queue:flush-failed requires --force.'],
	['queue:flush-failed --force', accepted({}, { force: true })],
	[
		'queue:flush-failed --force=no',
		'queue:flush-failed option --force does not take a value; pass --force on its own.',
	],
	[
		'queue:flush-failed --force --force',
		'queue:flush-failed option --force was given more than once.',
	],
	['queue:recover-quarantined', 'queue:recover-quarantined requires --force.'],
	['queue:failed 1 extra', 'queue:failed received too many arguments.'],
	['queue:retry', 'queue:retry requires <id|all>.'],
	['auth:provision-admin --email', 'Missing value for auth:provision-admin option --email.'],
	['auth:provision-admin --password-stdin --email=a@b.test --name -h', 'help'],
	['auth:provision-admin --password=x', 'Unknown option for auth:provision-admin: --password.'],
	['outbox:retry -- --old -listener', accepted({ 'event-id': '--old', listener: '-listener' })],
	['outbox:retry -41 x', 'Unknown option for outbox:retry: -41.'],
	['make:model Product -mz', 'Unknown option for make:model: -mz.'],
	['make:model Product --table=items --resource', 'Unknown option for make:model: --resource.'],
	['make:listener X', 'make:listener requires --event <dotted.event>.'],
	['make:listener X --event', 'Missing value for make:listener option --event.'],
	['run', 'run requires <file>.'],
	// The line ends in a space, so its last word is empty.
	['run ', 'run requires <file>.'],
	['queue:retry ', 'queue:retry requires <id|all>.'],
	['run --flag task.ts', 'Unknown option for run: --flag.'],
	['run task.ts --limit 1 --help', accepted({ file: 'task.ts' }, {}, ['--limit', '1', '--help'])],
	['dev -', 'dev received too many arguments.'],
	['dev --typo --help', 'help'],
	['start --migrate extra', 'start received too many arguments.'],
	['model:show', 'model:show requires <Model>.'],
	['secrets:check --typo -h', 'help'],
	['about --verbose', accepted()],
	['about --verbose=1', 'about option --verbose does not take a value; pass --verbose on its own.'],
	['queue:monitor --max --help', 'help'],
])('%s', (line, expected) => {
	expect(read(line)).toEqual(expected);
});

test('short flags combine and take a value after an equals sign', () => {
	const contract = {
		description: 'Build',
		arguments: [{ name: 'word', optional: true, description: 'w' }],
		options: {
			alpha: { type: 'boolean' as const, short: 'a', description: 'a' },
			beta: { type: 'boolean' as const, short: 'b', description: 'b' },
			limit: { type: 'string' as const, short: 'l', default: '5', description: 'l' },
		},
	};

	for (const argv of [['-ab', '-l=9'], ['-abl=9'], ['-abl', '9'], ['-ab', '--limit', '9']]) {
		expect(parseCommandLine('custom', contract, argv).options).toEqual({
			alpha: true,
			beta: true,
			limit: '9',
		});
	}

	expect(parseCommandLine('custom', contract, ['-l', '-1']).options).toEqual({ limit: '-1' });
	expect(parseCommandLine('custom', contract, ['-l=-a']).options).toEqual({ limit: '-a' });
	expect(parseCommandLine('custom', contract, ['-l==5']).options).toEqual({ limit: '=5' });
	// What is glued to a flag that takes a value is the value, whatever letters it has.
	expect(parseCommandLine('custom', contract, ['-la=5']).options).toEqual({ limit: 'a=5' });
	expect(parseCommandLine('custom', contract, ['--limit', '-']).options).toEqual({ limit: '-' });
	expect(parseCommandLine('custom', contract, ['--limit', '-az']).options).toEqual({
		limit: '-az',
	});
	expect(parseCommandLine('custom', contract, ['--', '-al=5'])).toMatchObject({
		args: { word: '-al=5' },
		options: { limit: '5' },
	});

	for (const [argv, message] of [
		[['--limit', '-a'], 'Missing value for custom option --limit.'],
		[['-l', '-b'], 'Missing value for custom option -l.'],
		[['--limit', '-a=1'], 'Missing value for custom option --limit.'],
		[['-l', '-l=5'], 'Missing value for custom option -l.'],
		[['-l='], 'Missing value for custom option --limit.'],
		[['--limit', '-ab'], 'Missing value for custom option --limit.'],
		[['-l', '-abl=5'], 'Missing value for custom option -l.'],
		// What follows the equals sign is a value, whatever letters it has.
		[['-ab=the'], 'custom option --beta does not take a value; pass --beta on its own.'],
		[['-az=1'], 'Unknown option for custom: -az.'],
		[['-za=1'], 'Unknown option for custom: -za.'],
		[['-h=1'], 'custom option --help does not take a value; pass --help on its own.'],
	] as const) {
		expect(() => parseCommandLine('custom', contract, argv)).toThrow(message);
	}

	expect(parseCommandLine('custom', contract, []).options).toEqual({ limit: '5' });
	expect(() => parseCommandLine('custom', contract, ['-ab', '-b'])).toThrow(
		'custom option -b was given more than once.',
	);
});

test('a choice outside the listed ones is refused without repeating it', () => {
	const contract = {
		description: 'Pick',
		options: {
			kind: { type: 'string' as const, choices: ['number', 'string'], description: 'k' },
		},
	};

	expect(parseCommandLine('custom', contract, ['--kind=string']).options).toEqual({
		kind: 'string',
	});
	expect(() => parseCommandLine('custom', contract, ['--kind=secret'])).toThrow(
		/^custom option --kind takes number, string\.\n/,
	);
});
