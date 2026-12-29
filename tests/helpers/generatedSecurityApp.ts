import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { parseFlags } from '../../packages/create-strata/src/flags.ts';
import { generateProject, resolveTemplateRoot } from '../../packages/create-strata/src/generate.ts';
import { collectSpawnOutput } from '../../scripts/bun-test-output';
import { candidatePackage, useStrataPackage } from '../../scripts/candidate-packages';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { grantPostgresAppRolePrivileges } from '../../src/core/workspace/postgresAppRole';

import { installOnCheckout } from './checkoutFramework';
import { createFixtureDatabase } from './fixtureDatabase';
import { generatedRuntimeGrants } from './generatedStarterMigrations';
import { loginName } from './isolatedPostgres';
import { generateWorkTrackerProject } from './workTracker/generateWorkTracker.ts';

const repoRoot = join(import.meta.dir, '../..');

async function run(args: string[], cwd: string, timeout: number): Promise<void> {
	const child = Bun.spawn(args, {
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout,
		killSignal: 'SIGKILL',
	});

	const { exitCode, output } = await collectSpawnOutput(child);

	assert.equal(exitCode, 0, `Generated fixture child failed:\n${output}`);
}

/** Drop a login once the database it held rights in is gone. */
async function dropLogin(role: string): Promise<void> {
	const sql = new SQL({ ...postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''), max: 1 });

	try {
		await sql.unsafe(`DROP ROLE IF EXISTS ${role}`);
	} finally {
		await sql.close();
	}
}

/**
 * A generated application of its own for one caller, on the published package unless `checkout` is
 * given. Every fixture is a PostgreSQL app with its own database.
 *
 * `runtimeRole: 'dedicated'` gives the fixture its own restricted login with a random
 * password and the application's runtime grants. Production profiles need it because
 * they refuse the development placeholder password.
 */
export async function createGeneratedSecurityApp(
	workspaces = true,
	extraFlags: readonly string[] = [],
	options: {
		/** An installed `create-strata` entry to generate with, for comparisons. */
		generator?: string;
		/**
		 * For an application that reaches past the public API: it runs the framework of the
		 * checkout at this path instead of the published package.
		 */
		checkout?: string;
		parentDirectory?: string;
		reference?: 'work-tracker';
		runtimeRole?: 'dedicated';
	} = {},
) {
	const { generator: installedGenerator, checkout } = options;

	if (installedGenerator && options.reference) {
		throw new Error(
			'Reference selection requires the candidate generator; an installed CLI has no reference option.',
		);
	}

	const flagName = (arg: string) => arg.split('=', 1)[0];

	const explicitFlags = new Set(extraFlags.map(flagName));

	const defaults = [
		// A caller that names the frontend decides the sign-in; otherwise React with API tokens.
		...(explicitFlags.has('--frontend') ? [] : ['--frontend=react', '--api-tokens']),
		...(workspaces ? ['--workspaces'] : []),
		'--registration',
		'--yes',
	];

	const flags = [...defaults.filter((arg) => !explicitFlags.has(flagName(arg))), ...extraFlags];

	const selected = parseFlags(['security-acceptance', ...flags]);

	// Disposed in reverse order when a step below fails, and by `close` otherwise.
	await using setup = new AsyncDisposableStack();

	const root = await mkdtemp(join(options.parentDirectory ?? tmpdir(), 'strata-security-'));

	setup.defer(() => rm(root, { recursive: true, force: true }));
	const app = join(root, 'app');

	if (installedGenerator) {
		await run(['bun', installedGenerator, 'app', ...flags], root, 60000);
	} else {
		const generation = {
			projectName: 'security-acceptance',
			targetDir: app,
			flags: selected,
			templateRoot: resolveTemplateRoot(),
		};

		if (options.reference === 'work-tracker') {
			generateWorkTrackerProject(generation);
		} else {
			generateProject(generation);
		}
	}

	const install = (directory: string) =>
		run(['bun', 'install', '--prefer-offline'], directory, 30000);

	if (checkout) {
		await installOnCheckout(app, { checkout, install });
	} else {
		const manifestPath = join(app, 'package.json');

		const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

		const samlPeer = JSON.parse(
			await readFile(join(repoRoot, 'node_modules/@node-saml/node-saml/package.json'), 'utf8'),
		);

		// This suite enables SAML at runtime; an external app must install its optional peer.
		manifest.dependencies['@node-saml/node-saml'] = samlPeer.version;
		useStrataPackage(manifest, await candidatePackage(root));
		await writeFile(manifestPath, JSON.stringify(manifest));
		await install(app);
	}

	const role = options.runtimeRole === 'dedicated' ? loginName('app') : undefined;

	// Registered before the database, so that it is dropped after it.
	if (role) {
		setup.defer(() => dropLogin(role));
	}

	const database = await createFixtureDatabase(setup, 'generated', selected.workspaces);

	const runtime = new URL(database.runtimeUrl);

	if (role) {
		const password = crypto.randomUUID().replaceAll('-', '');

		const target = new SQL({ ...postgresUrlOptions(database.migrationUrl), max: 1 });

		try {
			await target.unsafe(
				`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
			);
			const rls = selected.workspaces;

			await grantPostgresAppRolePrivileges(target, {
				database: database.name,
				role,
				rls,
				runtimeGrants: rls ? await generatedRuntimeGrants(app) : undefined,
			});
		} finally {
			await target.close();
		}
		runtime.username = role;
		runtime.password = password;
	}

	const owned = setup.move();

	return {
		app,
		migrationUrl: database.migrationUrl,
		runtimeUrl: runtime.href,
		operationsUrl: database.operationsUrl,
		close: () => owned.disposeAsync(),
	};
}
