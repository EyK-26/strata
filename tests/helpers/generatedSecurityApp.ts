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
import { postgresUrlOptions } from '../../src/core/database/postgresNative';

import { GeneratedSecurityAppOwner } from './generatedSecurityAppOwner';
import { fixtureLayers, parseFixtureArgs, publishedStarterArgs } from './starterFixture.ts';
import { generateWorkTrackerProject } from './workTracker/generateWorkTracker.ts';

const repoRoot = join(import.meta.dir, '../..');

/**
 * Owned acceptance infrastructure; no checked-in app or source-path runtime dependencies.
 * Every fixture is a PostgreSQL app with its own database. A `--tenancy` entry in
 * `extraFlags` comes later and overrides `tenancy` (for example `--tenancy=none`).
 *
 * `runtimeRole: 'dedicated'` gives the fixture its own login role with a random password and
 * directly granted DML rights in this database, without membership in a shared runtime
 * role. Production profiles need it: they refuse the development placeholder password.
 */
export async function createGeneratedSecurityApp(
	tenancy: 'rls' | 'none' = 'rls',
	extraFlags: readonly string[] = [],
	options: {
		publishedVersion?: string;
		parentDirectory?: string;
		reference?: 'work-tracker';
		publicProfile?: boolean;
		runtimeRole?: 'dedicated';
	} = {},
) {
	if (options.publishedVersion && options.reference) {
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
		'--mfa',
		...(!options.publishedVersion ? ['--saml'] : []),
		'--email-verification',
		'--scim',
		'--metrics',
		'--yes',
	];

	const flags = [...defaults.filter((arg) => !explicitFlags.has(flagName(arg))), ...extraFlags];

	const candidateFlags = options.publicProfile ? publishedStarterArgs(flags) : flags;

	const layers = fixtureLayers(parseFixtureArgs(['security-acceptance', ...candidateFlags]));

	if (!['none', 'rls'].includes(layers.tenancy)) {
		throw new Error('Invalid generated fixture tenancy override.');
	}

	const databaseName = `generated_security_${crypto.randomUUID().replaceAll('-', '')}`;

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

		if (options.publishedVersion) {
			if (!/^\d+\.\d+\.\d+$/.test(options.publishedVersion)) {
				throw new Error('Exact published version required.');
			}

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

			owner.admit();
			const manifestPath = join(app, 'package.json');

			const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

			const samlPeer = JSON.parse(
				await readFile(join(repoRoot, 'node_modules/@node-saml/node-saml/package.json'), 'utf8'),
			);

			// This suite enables SAML at runtime; an external app must install its optional peer.
			manifest.dependencies['@node-saml/node-saml'] = samlPeer.version;
			for (const part of ['core', 'bootstrap', 'cli'] as const) {
				owner.admit();
				manifest.dependencies[`@getstrata/${part}`] = `file:${await candidatePackage(part, root)}`;
			}

			owner.admit();
			await writeFile(manifestPath, JSON.stringify(manifest));
			await owner.runChild(['bun', 'install', '--prefer-offline'], app, 30000);
		}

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
				const migrationRole = `"${decodeURIComponent(admin.username).replaceAll('"', '""')}"`;

				await target.begin(async (transaction) => {
					for (const text of [
						`GRANT CONNECT ON DATABASE ${databaseName} TO ${role}`,
						`GRANT USAGE ON SCHEMA public TO ${role}`,
						`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
						`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`,
						`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrationRole} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
						`ALTER DEFAULT PRIVILEGES FOR ROLE ${migrationRole} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
					]) {
						await transaction.unsafe(text);
					}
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
