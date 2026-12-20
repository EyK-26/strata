import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ControllerActions } from '../../../packages/strata-starter/src/controllerActions.ts';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { usage } from '../../../packages/strata-starter/src/parseArgs.ts';
import { defaultLayers } from '../../../packages/strata-starter/src/presets.ts';
import { renderAuthProvider } from '../../../packages/strata-starter/src/renderAuth.ts';
import { renderConfigTs } from '../../../packages/strata-starter/src/renderBootstrap.ts';
import { renderDatabaseTs } from '../../../packages/strata-starter/src/renderDatabase.ts';
import { renderHttpFiles } from '../../../packages/strata-starter/src/renderHttp.ts';
import { renderStarterSchemaMigration } from '../../../packages/strata-starter/src/renderMigrations.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

const owned: string[] = [];

afterEach(() => {
	for (const root of owned.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function generate(args: string[] = []) {
	const root = mkdtempSync(join(tmpdir(), 'starter-polish-'));

	owned.push(root);
	const directory = join(root, 'app');

	const layers = fixtureLayers(parseFixtureArgs(['app', '--yes', ...args]));

	const plan = generateProject({
		projectName: 'app',
		targetDir: directory,
		layers,
		templateRoot: resolveTemplateRoot(),
	});

	return { directory, plan };
}

function inventory(directory: string, prefix = ''): string[] {
	return readdirSync(directory, { withFileTypes: true })
		.flatMap((entry) => {
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;

			return entry.isDirectory() ? inventory(join(directory, entry.name), path) : [path];
		})
		.sort();
}

test('generator metadata is an exact inventory while choices have one metadata owner', () => {
	const { directory, plan } = generate();

	const metadata = JSON.parse(readFileSync(join(directory, '.strata/generator.json'), 'utf8'));

	const choices = JSON.parse(readFileSync(join(directory, 'strata.layers.json'), 'utf8'));

	expect(Object.keys(metadata).sort()).toEqual(['emittedArtifacts', 'starter', 'version']);
	expect(metadata.version).toBe(plan.version);
	expect(metadata.emittedArtifacts).toEqual(inventory(directory));
	expect(choices.layers).toEqual({ ...plan.layers, database: 'postgres' });
	expect(metadata).not.toHaveProperty('layers');
	expect(metadata).not.toHaveProperty('decisions');
});

test('default generation omits unused integration settings, providers, routes and SSO helpers', () => {
	const { directory } = generate();

	const env = readFileSync(join(directory, '.env.example'), 'utf8');

	const config = readFileSync(join(directory, 'src/config/app.ts'), 'utf8');

	// Generation-time features are application defaults, not .env lines a container never sees.
	expect(config).toContain('"FEATURE_MFA": "true"');
	expect(config).toContain('"FEATURE_EMAIL_VERIFICATION": "true"');
	expect(config).toContain('"FEATURE_REGISTRATION": "false"');
	expect(env).not.toMatch(/^FEATURE_(MFA|EMAIL_VERIFICATION|REGISTRATION)=/m);

	for (const name of [
		'SAML_',
		'OIDC_',
		'GITHUB_',
		'STRIPE_',
		'SIEM_',
		'REDIS_',
		'METRICS_TOKEN',
		'FEATURE_SAML',
		'FEATURE_OAUTH',
		'FEATURE_BILLING',
		'FEATURE_SCIM',
		'TENANCY_DRIVER',
	]) {
		expect(env).not.toContain(name);
	}

	const auth = readFileSync(join(directory, 'src/bootstrap/auth.ts'), 'utf8');

	const api = readFileSync(join(directory, 'src/routes/api.ts'), 'utf8');

	const controllers = ['AuthController.ts', 'AuthWebController.ts']
		.map((file) => join(directory, 'src/http/controllers', file))
		.filter((file) => existsSync(file))
		.map((file) => readFileSync(file, 'utf8'))
		.join('\n');

	expect(auth).not.toContain('createSamlServiceProvider');
	expect(readFileSync(join(directory, 'src/config/auth.ts'), 'utf8')).not.toContain(
		'readSamlEnvOptions',
	);
	expect(api).not.toContain('/auth/saml');
	expect(api).not.toContain('completeBrowserSsoLogin');
	expect(controllers).toContain('extends AccountApiController');
	expect(controllers).toContain('extends AccountWebController');
	expect(controllers).not.toMatch(/completeSsoLogin|ssoLoginResponse|randomBytes/);
	expect(api).toContain('export function authApiRoutes');
	expect(api).not.toMatch(/^ {6}const /m);
});

test('SAML is an explicit complete React-cookie feature and honors negative flags and variants', () => {
	for (const auth of ['cookie', 'cookie-token']) {
		const { directory, plan } = generate([`--auth=${auth}`, '--saml']);

		expect(plan.decisions.saml).toBe(true);
		const api = readFileSync(join(directory, 'src/routes/api.ts'), 'utf8');

		const provider = readFileSync(join(directory, 'src/bootstrap/auth.ts'), 'utf8');

		const schema = readFileSync(
			join(directory, 'src/db/migrations/0001_starter_schema.ts'),
			'utf8',
		);

		const env = readFileSync(join(directory, '.env.example'), 'utf8');

		const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));

		expect(api).toContain('/auth/saml/acs');
		expect(provider).not.toContain('createSamlServiceProvider');
		expect(readFileSync(join(directory, 'src/config/auth.ts'), 'utf8')).toContain(
			'saml: readSamlEnvOptions',
		);
		expect(schema).toContain('CREATE TABLE IF NOT EXISTS auth_saml_assertions');
		expect(schema).toContain('DROP TABLE IF EXISTS auth_saml_assertions');
		expect(env).toContain('FEATURE_SAML=false');
		expect(env).toContain('SAML_IDP_CERT=');
		expect(env).toContain('# SAML_DISABLE_REQUESTED_AUTHN_CONTEXT=false');
		expect(env).toContain('# ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS=3600');
		expect(env).toContain('# ENTERPRISE_SSO_SESSION_REVISION=1');
		expect(env).toContain('OAUTH_STATE_SECRET=');
		expect(manifest.dependencies['@node-saml/node-saml']).toBe('^5.2.0');
		const disabled = compileStarterFeatures(
			fixtureLayers(parseFixtureArgs([`--auth=${auth}`, '--no-saml'])),
		);

		expect(disabled.decisions.saml).toBe(false);
		expect(renderAuthProvider(disabled)).not.toContain('createSamlServiceProvider');
		expect(renderStarterSchemaMigration(disabled)).not.toContain('auth_saml_assertions');
		expect(Object.values(renderHttpFiles(disabled)).join('\n')).not.toContain('/auth/saml');
	}

	for (const layers of [
		{ ...defaultLayers(), frontend: 'api' as const },
		{ ...defaultLayers(), auth: 'token' as const },
	]) {
		layers.extras.saml = true;
		expect(() => compileStarterFeatures(layers)).toThrow(
			'requires React with cookie authentication',
		);
	}
});

test('generation is deterministic, starts no formatter processes and pins native developer tools', () => {
	const subprocess = spyOn(Bun, 'spawnSync').mockImplementation(() => {
		throw new Error('Generation must not start an external formatter.');
	});

	try {
		const first = generate();

		const second = generate();

		const paths = inventory(first.directory);

		expect(paths).toEqual(inventory(second.directory));
		for (const path of paths) {
			expect(readFileSync(join(first.directory, path), 'utf8')).toBe(
				readFileSync(join(second.directory, path), 'utf8'),
			);
		}

		const pin = readFileSync(join(import.meta.dir, '../../../.bun-version'), 'utf8');

		const manifest = JSON.parse(readFileSync(join(first.directory, 'package.json'), 'utf8'));

		expect(readFileSync(join(first.directory, '.bun-version'), 'utf8')).toBe(pin);
		expect(manifest.scripts).toMatchObject({
			test: 'bun test',
			format: 'bun fmt',
			'format:check': 'bun fmt --check',
		});
		expect(readFileSync(join(first.directory, '.editorconfig'), 'utf8')).toContain('root = true');
		expect(subprocess).not.toHaveBeenCalled();
	} finally {
		subprocess.mockRestore();
	}
	expect(() => parseFixtureArgs(['app', '--force'])).toThrow();
	expect(usage()).not.toContain('--force');
});

test('unused controller dependencies are not retained and handler factories remain callable', async () => {
	const actions = new ControllerActions('FixtureController');

	actions.add('index', 'async (_request, _ports) => new Response("ok")');
	const source = actions.render('  constructor(private readonly unused: object) {}', ['unused']);

	expect(source).not.toContain('private readonly unused');
	expect(source).not.toContain('const { unused }');
	const javascript = new Bun.Transpiler({ loader: 'ts' }).transformSync(
		source.replace('export class', 'class'),
	);

	const Fixture: new (unused: object) => { index(): Promise<Response> } = new Function(
		`${javascript}\nreturn FixtureController;`,
	)();

	expect(await (await new Fixture({}).index()).text()).toBe('ok');
});

test('database modules reuse app defaults and preserve caller-owned explicit URLs', async () => {
	const { directory, plan } = generate(['--tenancy=rls']);

	const modulePath = join(directory, 'database-probe.ts');

	// Replace only the imported framework resolver, exercising the real generated environment logic.
	const source = renderDatabaseTs('app', plan)
		.replace(
			'import { resolveDatabaseOptions } from "@getstrata/bootstrap/databaseCommands";',
			'const resolveDatabaseOptions = (environment: object) => environment;',
		)
		.replace(
			'import { isProductionEnv } from "@getstrata/core/runtime/appEnv";',
			'const isProductionEnv = (environment: Record<string,string|undefined>) => environment.APP_ENV === "production";',
		)
		.replace('../config/app.ts', './src/config/app.ts');

	writeFileSync(modulePath, source);
	const probe = await import(modulePath);

	const config = await import(join(directory, 'src/config/app.ts'));

	const defaults = probe.databaseEnvironment({ APP_ENV: 'local' });

	expect(defaults.DATABASE_URL).toBe(config.default.defaults.DATABASE_URL);
	expect(defaults.MIGRATION_DATABASE_URL).toBe(config.default.defaults.MIGRATION_DATABASE_URL);
	expect(defaults.OPERATIONS_DATABASE_URL).toBe(config.default.defaults.OPERATIONS_DATABASE_URL);
	expect(Object.isFrozen(defaults)).toBe(true);
	const explicit = { APP_ENV: 'local', DATABASE_URL: 'postgres://runtime:private@db.test/app' };

	expect(probe.databaseEnvironment(explicit)).toEqual(explicit);
	expect(probe.databaseEnvironment({ APP_ENV: 'production' })).toEqual({ APP_ENV: 'production' });
	expect(renderDatabaseTs('app', plan)).not.toContain('postgresql://');
	expect(renderConfigTs(plan, 'app')).not.toContain('"TENANCY_DRIVER"');
});
