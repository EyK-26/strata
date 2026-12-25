import { linkSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { type EnvRecord, isProductionEnv } from '@getstrata/core/runtime/appEnv';

import { seederScaffold } from '../scaffold/makeApplication.ts';
import { scaffoldChoices } from '../scaffold/utils.ts';
import { spawnBun } from '../spawnBun.ts';
import type { StrataAppConfig } from '../types.ts';

import type { Diagnostic } from './diagnostics.ts';
import { seedEntry } from './migrate.ts';
import type { ModelCommand } from './models.ts';
import type { TinkerStreams } from './tinker.ts';

export type Tool = Diagnostic | ModelCommand | 'down' | 'up' | 'tinker' | 'db:seed' | 'test';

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

	if (tenant !== undefined && !/^[1-9]\d*$/.test(tenant)) {
		throw new Error('--tenant must be a positive integer.');
	}

	let file: string | undefined;

	if (name) {
		file = join(realpathSync(app.root), ...seederScaffold(name).segments);

		if (realpathSync(file) !== file) {
			throw new Error('Seeder paths cannot include symbolic links.');
		}
	}

	const run = await seedEntry(app, file);

	await run(Object.freeze({ ...env }), tenant === undefined ? undefined : Number(tenant));
}

export async function runTool(
	name: Tool,
	app: StrataAppConfig,
	args: string[],
	env: EnvRecord,
	launch = spawnBun,
	shell: TinkerStreams = {},
) {
	if (name === 'down' || name === 'up') {
		return maintenance(app.root, name === 'down', args);
	}

	if (name === 'model:show' || name === 'model:check' || name === 'model:sync') {
		const { runModelCommand } = await import('./models.ts');

		return runModelCommand(name, app, args, env);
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

	if (name === 'tinker') {
		const { runTinker } = await import('./tinker.ts');

		return runTinker(app, args, shell);
	}

	if (args.includes('--database')) {
		const { testEnvironment } = await import('@getstrata/bootstrap/testDatabase');

		const choices = await scaffoldChoices(app.root);

		if (!testEnvironment(env, { tenancy: choices?.tenancy === 'rls' ? 'rls' : undefined })) {
			throw new Error('Configure TEST_DATABASE_URL and, for RLS, TEST_OPERATIONS_DATABASE_URL.');
		}
	}

	const { runTests } = await import('./test.ts');

	const code = await runTests(app, args, launch);

	if (code !== 0) {
		process.exitCode = code;
	}
}
