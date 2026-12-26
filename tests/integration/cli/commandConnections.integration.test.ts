/**
 * What each class of command of a generated application opens, seen from outside: the
 * PostgreSQL logins that connect, Redis, and the HTTP port.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';

import { createConnectionRecorder } from '../../helpers/connectionRecorder';
import { bootOnFreePort } from '../../helpers/freePort';
import { createGeneratedCliApp } from '../../helpers/generatedCliApp';
import { writeSourceTsconfig } from '../../helpers/sourceTsconfig';

const cli = resolve(import.meta.dir, '../../../packages/strata-framework/cli/cli.ts');

let app: Awaited<ReturnType<typeof createGeneratedCliApp>>;

let recorder: ReturnType<typeof createConnectionRecorder>;

/** The application's service URLs, pointed at the recorder. */
let env: Record<string, string>;

/** The three PostgreSQL logins, and the combinations commands open. */
let logins: {
	none: string[];
	redis: string[];
	migration: string[];
	booted: string[];
	migrate: string[];
	everything: string[];
};

beforeAll(async () => {
	app = await createGeneratedCliApp();
	// `start` launches its server as a child without the override; it reads this file.
	await writeSourceTsconfig(join(app.directory, 'tsconfig.json'));
	recorder = createConnectionRecorder({
		postgres: app.env.MIGRATION_DATABASE_URL ?? '',
		redis: app.env.REDIS_URL ?? '',
	});
	env = Object.fromEntries(
		[
			'DATABASE_URL',
			'APP_DATABASE_URL',
			'MIGRATION_DATABASE_URL',
			'OPERATIONS_DATABASE_URL',
			'REDIS_URL',
		].map((name) => [name, recorder.through(app.env[name] ?? '')]),
	);

	const { operations, runtime } = app.roles;

	const migration = new URL(app.env.MIGRATION_DATABASE_URL ?? '').username;

	logins = {
		none: [],
		redis: ['redis'],
		migration: [migration],
		booted: [operations, runtime, 'redis'],
		migrate: [operations, runtime, migration],
		everything: [operations, runtime, migration, 'redis'],
	};
}, 120_000);

afterAll(async () => {
	recorder?.stop();
	await app?.close();
});

test('commands that only describe the application open nothing', async () => {
	for (const command of [
		'list',
		'help migrate',
		'about',
		'config:show',
		'route:list',
		'event:list',
		'policy:list',
		'openapi:generate',
		'secrets:check',
	]) {
		recorder.reset();
		const result = await app.strata(command.split(' '), { env });

		expect({ command, code: result.code, stderr: result.code ? result.stderr : '' }).toEqual({
			command,
			code: 0,
			stderr: '',
		});
		expect({ command, opened: recorder.opened() }).toEqual({ command, opened: logins.none });
	}
}, 120_000);

test('operator, database and migration commands open only the logins they need', async () => {
	const expected: Record<string, keyof typeof logins> = {
		'migrate:status': 'migration',
		migrate: 'migrate',
		'queue:quarantined': 'redis',
		'model:show User': 'booted',
		'model:check': 'booted',
		'db:show': 'booted',
		'db:table users': 'booted',
		'schedule:list': 'booted',
		'queue:failed': 'booted',
		'queue:monitor': 'booted',
		'outbox:failed': 'booted',
		'encryption:rotate': 'booted',
		doctor: 'everything',
	};

	for (const [command, opens] of Object.entries(expected)) {
		recorder.reset();
		const result = await app.strata(command.split(' '), { env });

		expect({ command, code: result.code, stderr: result.code ? result.stderr : '' }).toEqual({
			command,
			code: 0,
			stderr: '',
		});
		expect({ command, opened: recorder.opened() }).toEqual({ command, opened: logins[opens] });
	}
}, 180_000);

function accepts(port: number): Promise<boolean> {
	return fetch(`http://127.0.0.1:${port}/live`).then(
		() => true,
		() => false,
	);
}

/**
 * Start `command`, wait for the line that says it is up, observe it, then stop it with SIGTERM
 * and return its exit code with what it had opened.
 */
async function runUntil(command: string, ready: string, port: number) {
	recorder.reset();
	const child = Bun.spawn(
		[
			process.execPath,
			'--no-env-file',
			`--tsconfig-override=${app.tsconfig}`,
			cli,
			...command.split(' '),
		],
		{
			cwd: app.directory,
			env: { ...app.env, ...env, PORT: String(port), HOST: '127.0.0.1' },
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);

	const errors = new Response(child.stderr).text();

	// Read to the end, so the command's last lines have a reader.
	let output = '';

	const up = Promise.withResolvers<boolean>();

	const drained = (async () => {
		const decoder = new TextDecoder();

		for await (const chunk of child.stdout) {
			output += decoder.decode(chunk, { stream: true });

			if (output.includes(ready)) {
				up.resolve(true);
			}
		}

		up.resolve(false);
	})();

	try {
		if (!(await up.promise)) {
			const stderr = await errors;

			throw Object.assign(new Error(`${command} did not start: ${stderr}`), {
				...(stderr.includes('EADDRINUSE') ? { code: 'EADDRINUSE', syscall: 'listen' } : {}),
			});
		}

		const listening = await accepts(port);

		const opened = recorder.opened();

		child.kill('SIGTERM');

		return { listening, opened, code: await child.exited };
	} finally {
		child.kill('SIGKILL');
		await child.exited;
		await drained;
	}
}

test('only start listens for HTTP; workers open their own services; SIGTERM exits 0', async () => {
	const previousUrl = process.env.APP_URL;

	try {
		for (const [command, ready, listens] of [
			['start', 'Listening on', true],
			['queue:work', 'Starting Redis queue polling', false],
			['outbox:work', '[outbox:work]', false],
		] as const) {
			const { value } = await bootOnFreePort((port) => runUntil(command, ready, port));

			expect({ command, ...value }).toEqual({
				command,
				listening: listens,
				opened: logins.booted,
				code: 0,
			});
		}
	} finally {
		if (previousUrl === undefined) {
			delete process.env.APP_URL;
		} else {
			process.env.APP_URL = previousUrl;
		}
	}
}, 120_000);

test('the process environment wins over .env, which wins over the application default', async () => {
	const file = join(app.directory, '.env');

	// The application's own default is `array`.
	const show = async (processValue?: string) => {
		const child = Bun.spawn(
			[process.execPath, `--tsconfig-override=${app.tsconfig}`, cli, 'config:show'],
			{
				cwd: app.directory,
				env: {
					...app.env,
					CACHE_DRIVER: processValue,
				},
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

		const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);

		expect(code).toBe(0);

		return (JSON.parse(stdout) as { cache: string }).cache;
	};

	expect(await show()).toBe('array');
	await Bun.write(file, 'CACHE_DRIVER=redis\n');

	try {
		expect(await show()).toBe('redis');
		expect(await show('array')).toBe('array');
	} finally {
		await Bun.file(file).delete();
	}
}, 120_000);

test('start exits cleanly on SIGTERM when nothing reads its output any more', async () => {
	const { value: code } = await bootOnFreePort(async (port) => {
		const child = Bun.spawn(
			[process.execPath, '--no-env-file', `--tsconfig-override=${app.tsconfig}`, cli, 'start'],
			{
				cwd: app.directory,
				env: { ...app.env, ...env, PORT: String(port), HOST: '127.0.0.1' },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

		const errors = new Response(child.stderr).text();

		try {
			const decoder = new TextDecoder();

			let output = '';

			// Leaving the loop closes the reading end of the pipe.
			for await (const chunk of child.stdout) {
				output += decoder.decode(chunk, { stream: true });

				if (output.includes('Listening on')) {
					break;
				}
			}

			if (!output.includes('Listening on')) {
				const stderr = await errors;

				throw Object.assign(new Error(`start did not start: ${stderr}`), {
					...(stderr.includes('EADDRINUSE') ? { code: 'EADDRINUSE', syscall: 'listen' } : {}),
				});
			}

			// The request's log line has nowhere to go.
			expect(await accepts(port)).toBe(true);
			child.kill('SIGTERM');

			return await child.exited;
		} finally {
			child.kill('SIGKILL');
			await child.exited;
		}
	});

	expect(code).toBe(0);
}, 60_000);
