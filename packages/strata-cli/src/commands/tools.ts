import { linkSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ReplOptions } from 'node:repl';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import type { DatabaseSession, TransactionSession } from '@getstrata/core/database/session';
import { type EnvRecord, isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { runApplicationCommand } from '../projectCommands.ts';
import { seederScaffold } from '../scaffold/makeApplication.ts';
import { scaffoldChoices } from '../scaffold/utils.ts';
import { spawnBun } from '../spawnBun.ts';
import type { StrataAppConfig } from '../types.ts';

import type { Diagnostic } from './diagnostics.ts';
import { seedEntry } from './migrate.ts';

export type Tool = Diagnostic | 'down' | 'up' | 'tinker' | 'db:seed' | 'test';

function maintenance(root: string, down: boolean, args: string[]) {
	const {
		values: { retry = '60' },
	} = parseArgs({ args, options: { retry: { type: 'string' } } });

	if (!/^[1-9]\d*$/.test(retry) || Number(retry) > 86400) {
		throw new Error('--retry must be an integer from 1 to 86400 seconds.');
	}

	const directory = join(root, '.strata');

	mkdirSync(directory, { recursive: true });

	if (!lstatSync(directory).isDirectory()) {
		throw new Error('Expected .strata to be a directory, not a symbolic link.');
	}

	const marker = join(directory, 'maintenance.json');

	const current = lstatSync(marker, { throwIfNoEntry: false });

	if (current && !current.isFile()) {
		throw new Error('Expected a regular maintenance marker.');
	}

	if (down && !current) {
		// A reader must never see a partially written marker. Never replace another operator's file.
		const temp = join(directory, crypto.randomUUID());

		writeFileSync(temp, JSON.stringify({ retryAfter: Number(retry) }), { flag: 'wx', mode: 0o600 });
		try {
			linkSync(temp, marker);
		} finally {
			unlinkSync(temp);
		}
	} else if (!down && current) {
		unlinkSync(marker);
	}

	console.log(`Maintenance mode ${down ? 'enabled' : 'disabled'}.`);
}

async function seed(app: StrataAppConfig, args: string[], env: EnvRecord) {
	const {
		values: { tenant },
		positionals: [name, ...extra],
	} = parseArgs({ args, allowPositionals: true, options: { tenant: { type: 'string' } } });

	if (extra.length || name === '') {
		throw new Error('db:seed accepts one nonempty seeder name or no arguments.');
	}

	if (!name) {
		if (tenant !== undefined) {
			throw new Error('--tenant requires a named seeder.');
		}

		const run = await seedEntry(app);

		await run(Object.freeze({ ...env }));

		return;
	}

	const rls = (await scaffoldChoices(app.root))?.tenancy === 'rls';

	if (rls !== (tenant !== undefined)) {
		throw new Error('Use --tenant <id> exactly for workspace seeders in RLS applications.');
	}

	const file = join(realpathSync(app.root), ...seederScaffold(name).segments);

	if (realpathSync(file) !== file) {
		throw new Error('Seeder paths cannot include symbolic links.');
	}

	const entry: object = await import(pathToFileURL(file).href);

	const id = basename(file, '.ts');

	const run: unknown = Reflect.get(entry, id);

	if (typeof run !== 'function') {
		throw new Error(`Expected seeder function ${id}.`);
	}

	const work = (session: DatabaseSession | TransactionSession) =>
		Reflect.apply(run, undefined, [session]);

	await runApplicationCommand(
		app,
		{
			description: 'Run a seeder',
			async run({ withDatabase, withWorkspace }) {
				if (rls) {
					await withWorkspace(tenant, work);
				} else {
					await withDatabase(work);
				}
			},
		},
		{ args: {}, options: {} },
	);
}

export async function runTool(
	name: Tool,
	app: StrataAppConfig,
	args: string[],
	env: EnvRecord,
	launch = spawnBun,
	shell: ReplOptions = {},
) {
	if (name === 'down' || name === 'up') {
		return maintenance(app.root, name === 'down', args);
	}

	if (name !== 'test' && name !== 'tinker' && name !== 'db:seed') {
		const { runDiagnostic } = await import('./diagnostics.ts');

		return runDiagnostic(name, app, args, env);
	}

	if (isProductionEnv(env)) {
		throw new Error(`${name} is disabled outside development and test environments.`);
	}

	if (name === 'db:seed') {
		return seed(app, args, env);
	}

	if (name === 'test') {
		if (args.includes('--database')) {
			const { testEnvironment } = await import('@getstrata/bootstrap/testing');

			if (!testEnvironment(env, { rls: (await scaffoldChoices(app.root))?.tenancy === 'rls' })) {
				throw new Error('Configure TEST_DATABASE_URL and, for RLS, TEST_OPERATIONS_DATABASE_URL.');
			}
		}

		const code = await launch(app, ['test', ...args.filter((arg) => arg !== '--database')]);

		if (code !== 0) {
			process.exitCode = code;
		}

		return;
	}

	const { start } = await import('node:repl');

	await runApplicationCommand(
		app,
		{
			description: 'Local application shell',
			async run({ app, withWorkspace, withDatabase }) {
				const repl = start({ prompt: 'strata> ', ...shell });

				Object.assign(repl.context, { app, withDatabase, withWorkspace });
				await new Promise<void>((resolve) => repl.once('exit', resolve));
			},
		},
		{ args: {}, options: {} },
	);
}
