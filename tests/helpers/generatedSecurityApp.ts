import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../packages/strata-starter/src/generate.ts';
import { candidatePackage } from '../../scripts/candidate-packages';
import { writeComposition } from '../../scripts/generated-app.ts';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { grantPostgresAppRolePrivileges } from '../../src/core/tenant/postgresAppRole';

import { GeneratedSecurityAppOwner } from './generatedSecurityAppOwner';
import { generatedRuntimeGrants } from './generatedStarterMigrations';
import { fixtureLayers, parseFixtureArgs, publishedStarterArgs } from './starterFixture.ts';
import { generateWorkTrackerProject } from './workTracker/generateWorkTracker.ts';

const repoRoot = join(import.meta.dir, '../..');

/**
 * Owned acceptance infrastructure; no checked-in app or source-path runtime dependencies.
 * Every fixture is a PostgreSQL app with its own database. A `--tenancy` entry in
 * `extraFlags` comes later and overrides `tenancy` (for example `--tenancy=none`).
 *
 * `runtimeRole: 'dedicated'` gives the fixture its own restricted login with a random
 * password and the application's runtime grants. Production profiles need it because
 * they refuse the development placeholder password.
 */
export async function createGeneratedSecurityApp(
	tenancy: 'rls' | 'none' = 'rls',
	extraFlags: readonly string[] = [],
	options: {
		publishedVersion?: string;
		/** An installed public CLI and the runtime archives to install, for comparisons. */
		installed?: { generator: string; archives: Record<'core' | 'bootstrap' | 'cli', string> };
		parentDirectory?: string;
		reference?: 'work-tracker';
		publicProfile?: boolean;
		runtimeRole?: 'dedicated';
		/** Generate without the MFA and email verification defaults. */
		assurance?: false;
	} = {},
) {
	const installedGenerator = options.installed?.generator;

	if ((options.publishedVersion || installedGenerator) && options.reference) {
		throw new Error(
			'Reference selection requires the candidate generator; the published CLI has no reference option.',
		);
	}

	const migrationUrl = process.env.MIGRATION_DATABASE_URL;

	const runtimeUrl = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

	if (!migrationUrl || !runtimeUrl) {
		throw new Error(
			'Generated security acceptance requires migration and restricted runtime Postgres URLs.',
		);
	}

	if (!['rls', 'none'].includes(tenancy)) {
		throw new Error('Invalid generated fixture tenancy.');
	}

	if (options.publishedVersion !== undefined && !/^\d+\.\d+\.\d+$/.test(options.publishedVersion)) {
		throw new Error('Exact published version required.');
	}

	if (
		options.parentDirectory !== undefined &&
		(typeof options.parentDirectory !== 'string' || !options.parentDirectory.trim())
	) {
		throw new Error('Invalid generated fixture parent directory.');
	}

	const admin = new URL(migrationUrl);

	const runtime = new URL(runtimeUrl);

	if (!['postgres:', 'postgresql:'].includes(admin.protocol)) {
		throw new Error('Invalid generated fixture admin URL protocol.');
	}

	if (!['postgres:', 'postgresql:'].includes(runtime.protocol)) {
		throw new Error('Invalid generated fixture runtime URL protocol.');
	}

	const flagName = (arg: string) => arg.split('=', 1)[0]?.replace(/^--no-/, '--');

	const explicitFlags = new Set(extraFlags.map(flagName));

	const defaults = [
		'--frontend=react',
		`--tenancy=${tenancy}`,
		'--api-tokens',
		...(options.assurance === false ? [] : ['--mfa', '--email-verification']),
		...(!options.publishedVersion ? ['--registration'] : []),
		'--metrics',
		'--yes',
	];

	const flags = [...defaults.filter((arg) => !explicitFlags.has(flagName(arg))), ...extraFlags];

	const candidateFlags = options.publicProfile ? publishedStarterArgs(flags) : flags;

	const layers = fixtureLayers(parseFixtureArgs(['security-acceptance', ...candidateFlags]));

	if (!['none', 'rls'].includes(layers.tenancy)) {
		throw new Error('Invalid generated fixture tenancy override.');
	}

	const databaseName = `generated_security_test_${crypto.randomUUID().replaceAll('-', '')}`;

	const owner = new GeneratedSecurityAppOwner(databaseName);

	const setup = (async () => {
		owner.admit();
		const root = await mkdtemp(join(options.parentDirectory ?? tmpdir(), 'strata-security-'));

		owner.root = root;
		owner.admit();
		const app = join(root, 'app');

		const controlUrl = new URL(admin);

		controlUrl.pathname = '/postgres';
		owner.connectionAttempted = true;
		const control = new SQL(postgresUrlOptions(controlUrl.href));

		owner.postgres = control;

		if (installedGenerator) {
			await owner.runChild(
				['bun', installedGenerator, 'app', ...publishedStarterArgs(flags)],
				root,
				60000,
			);
		}

		if (options.publishedVersion) {
			if (!/^\d+\.\d+\.\d+$/.test(options.publishedVersion)) {
				throw new Error('Exact published version required.');
			}

			if (!installedGenerator) {
				await owner.runChild(
					[
						'bun',
						'x',
						'--bun',
						`create-strata@${options.publishedVersion}`,
						'app',
						...publishedStarterArgs(flags),
					],
					root,
					60000,
				);
			}

			// Registry qualification pins the requested release rather than allowing
			// an older generator's caret ranges to install a newer runtime silently.
			owner.admit();
			const manifestPath = join(app, 'package.json');

			const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

			for (const part of ['core', 'bootstrap', 'cli']) {
				manifest.dependencies[`@getstrata/${part}`] = options.publishedVersion;
			}

			owner.admit();
			await writeFile(manifestPath, JSON.stringify(manifest));
			await owner.runChild(['bun', 'install'], app, 60000);
			for (const part of ['core', 'bootstrap', 'cli'] as const) {
				const manifest = JSON.parse(
					await readFile(join(app, `node_modules/@getstrata/${part}/package.json`), 'utf8'),
				);

				if (manifest.version !== options.publishedVersion) {
					throw new Error(`Unexpected published ${part} version: ${manifest.version}`);
				}
			}
		} else {
			owner.admit();

			if (!installedGenerator) {
				const generation = {
					projectName: 'security-acceptance',
					targetDir: app,
					layers,
					templateRoot: resolveTemplateRoot(),
				};

				if (options.reference === 'work-tracker') {
					generateWorkTrackerProject(generation);
				} else {
					generateProject(generation);
				}
			}

			owner.admit();
			const manifestPath = join(app, 'package.json');

			const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

			if (!installedGenerator) {
				const samlPeer = JSON.parse(
					await readFile(join(repoRoot, 'node_modules/@node-saml/node-saml/package.json'), 'utf8'),
				);

				// This suite enables SAML at runtime; an external app must install its optional peer.
				manifest.dependencies['@node-saml/node-saml'] = samlPeer.version;
			}

			for (const part of ['core', 'bootstrap', 'cli'] as const) {
				owner.admit();
				const archive = options.installed?.archives[part] ?? (await candidatePackage(part, root));

				manifest.dependencies[`@getstrata/${part}`] = `file:${archive}`;
			}

			owner.admit();
			await writeFile(manifestPath, JSON.stringify(manifest));
			await owner.runChild(['bun', 'install', '--prefer-offline'], app, 30000);
		}

		writeComposition(app);
		owner.admit();
		owner.database = 'attempted';
		await control.unsafe(`CREATE DATABASE ${databaseName}`);
		owner.database = 'acquired';
		owner.admit();
		admin.pathname = runtime.pathname = `/${databaseName}`;

		if (options.runtimeRole === 'dedicated') {
			const role = `q01_${crypto.randomUUID().replaceAll('-', '').slice(0, 18)}`;

			const password = crypto.randomUUID().replaceAll('-', '');

			owner.role = role;
			owner.admit();
			owner.roleState = 'attempted';
			await control.unsafe(
				`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
			);
			owner.roleState = 'acquired';
			const target = new SQL({ ...postgresUrlOptions(admin.href), max: 1 });

			try {
				const rls = layers.tenancy === 'rls';

				await grantPostgresAppRolePrivileges(target, {
					database: databaseName,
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

		const operationsUrl =
			layers.tenancy === 'rls'
				? await owner.provisionOperationsRole(admin.href, runtime.href)
				: undefined;

		return {
			app,
			migrationUrl: admin.href,
			runtimeUrl: runtime.href,
			operationsUrl,
			resolve: createRequire(join(app, 'package.json')).resolve,
			close: owner.close,
		};
	})();

	try {
		const fixture = await owner.observeSetup(setup);

		owner.handoff();

		return fixture;
	} catch (error) {
		return owner.failSetup(error);
	}
}
