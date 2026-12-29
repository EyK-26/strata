import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { SQL } from 'bun';

import { parseFlags } from '../../packages/create-strata/src/flags.ts';
import { generateProject, resolveTemplateRoot } from '../../packages/create-strata/src/generate';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';

import { installApplicationPackages } from './applicationPackages';
import { encryptionKeyring } from './encryptionKeyring';
import { createIsolatedPostgres, loginName } from './isolatedPostgres';
import { writeSourceTsconfig } from './sourceTsconfig';

const repository = resolve(import.meta.dir, '../..');

/** The generated `.env.example` assignments; values are single-line, optionally quoted. */
function dotenvValues(source: string): Record<string, string> {
	const values: Record<string, string> = {};

	for (const [, key, value] of source.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)) {
		values[key ?? ''] = value?.replace(/^(["'])(.*)\1$/, '$2') ?? '';
	}

	return values;
}

/**
 * A generated application (RLS and API-only unless `profile` says otherwise) on its own migrated
 * PostgreSQL database, with a runtime login and an operations login holding only the workspace
 * lookup, driven through the real CLI.
 */
async function createGeneratedCliApp({
	frontend = 'api',
	workspaces = true,
	packages = false,
}: {
	frontend?: 'api' | 'react';
	workspaces?: boolean;
	/** Installs the application's own packages, which its pages and its type check need. */
	packages?: boolean;
} = {}) {
	const database = await createIsolatedPostgres('generated_cli');

	const parent = await mkdtemp(join(tmpdir(), 'strata-generated-cli-'));

	const directory = join(parent, 'app');

	const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 18);

	const roles = { runtime: loginName('cli_runtime'), operations: loginName('cli_operations') };

	const passwords = { runtime: crypto.randomUUID(), operations: crypto.randomUUID() };

	const loginUrl = (kind: 'runtime' | 'operations') => {
		const url = new URL(database.url);

		url.username = roles[kind];
		url.password = passwords[kind];

		return url.href;
	};

	const admin = async (...statements: string[]) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			for (const statement of statements) {
				await sql.unsafe(statement);
			}
		} finally {
			await sql.close();
		}
	};

	const close = async () => {
		await admin(
			`DROP OWNED BY ${roles.runtime}, ${roles.operations}`,
			`DROP ROLE ${roles.runtime}, ${roles.operations}`,
		);
		await database.drop();
		await rm(parent, { recursive: true, force: true });
	};

	await admin(
		`CREATE ROLE ${roles.runtime} LOGIN PASSWORD '${passwords.runtime}'`,
		`CREATE ROLE ${roles.operations} LOGIN PASSWORD '${passwords.operations}' BYPASSRLS NOINHERIT`,
	);

	generateProject(
		{
			projectName: 'cli-app',
			targetDir: directory,
			flags: parseFlags([
				'cli-app',
				`--frontend=${frontend}`,
				...(workspaces ? ['--workspaces'] : []),
				'--yes',
			]),
			templateRoot: resolveTemplateRoot(),
		},
		'bun',
	);

	if (packages) {
		await installApplicationPackages(directory);
	}

	const tsconfig = await writeSourceTsconfig(join(parent, 'source-tsconfig.json'));

	const env: Record<string, string> = {
		...dotenvValues(await readFile(join(directory, '.env.example'), 'utf8')),
		PATH: process.env.PATH ?? '',
		APP_ENV: 'development',
		DATABASE_URL: loginUrl('runtime'),
		APP_DATABASE_URL: loginUrl('runtime'),
		MIGRATION_DATABASE_URL: database.url,
		...(workspaces ? { OPERATIONS_DATABASE_URL: loginUrl('operations') } : {}),
		REDIS_URL: process.env.REDIS_URL ?? '',
		QUEUE_DRIVER: 'redis',
		APP_KEY_PREFIX: `cli-${suffix}`,
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
	};

	/** Run `bun strata <args>` in the application, with piped input. */
	const strata = async (
		args: string[],
		options: { stdin?: string; env?: Record<string, string> } = {},
	) => {
		const child = Bun.spawn(
			[
				process.execPath,
				'--no-env-file',
				`--tsconfig-override=${tsconfig}`,
				join(repository, 'packages/strata-framework/cli/cli.ts'),
				...args,
			],
			{
				cwd: directory,
				env: { ...env, ...options.env },
				stdin: new TextEncoder().encode(options.stdin ?? ''),
				stdout: 'pipe',
				stderr: 'pipe',
				// A command that leaves a handle open fails its test instead of outliving it.
				timeout: 60_000,
			},
		);

		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		return { code, stdout, stderr };
	};

	try {
		const migrated = await strata(['migrate']);

		if (migrated.code !== 0) {
			throw new Error(`Generated application migration failed: ${migrated.stderr}`);
		}

		// Migrating a local database grants the operations login everything; keep only the lookup.
		if (workspaces) {
			await admin(
				`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${roles.operations}`,
				`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${roles.operations}`,
				`GRANT USAGE ON SCHEMA public TO ${roles.operations}`,
				`GRANT SELECT (id, slug, status) ON public.workspaces TO ${roles.operations}`,
				"INSERT INTO workspaces (slug) VALUES ('approved')",
			);
		}
	} catch (error) {
		await close();
		throw error;
	}

	return { directory, tsconfig, env, roles, passwords, admin, strata, close };
}

export { createGeneratedCliApp };
