import { afterEach, expect, spyOn, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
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
import { renderAuthConfig } from '../../../packages/strata-starter/src/renderAuth.ts';
import { renderConfigTs } from '../../../packages/strata-starter/src/renderBootstrap.ts';
import { renderDatabaseTs } from '../../../packages/strata-starter/src/renderDatabase.ts';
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

test('default generation omits unused integration settings, providers, routes and SSO helpers', () => {
	const { directory } = generate();

	const env = readFileSync(join(directory, '.env.example'), 'utf8');

	const config = readFileSync(join(directory, 'src/config/app.ts'), 'utf8');

	// Generation-time features are application defaults, not .env lines a container never sees.
	expect(config).not.toMatch(/FEATURE_(MFA|EMAIL_VERIFICATION|REGISTRATION)/);
	expect(readFileSync(join(directory, 'src/config/auth.ts'), 'utf8')).toContain(
		'registration: false',
	);

	for (const name of [
		'SAML_',
		'OIDC_',
		'GITHUB_',
		'STRIPE_',
		'SIEM_',
		'REDIS_',
		'METRICS_TOKEN',
		'TENANCY_DRIVER',
	]) {
		expect(env).not.toContain(name);
	}

	const auth = readFileSync(join(directory, 'src/config/auth.ts'), 'utf8');

	const api = readFileSync(join(directory, 'src/routes/api.ts'), 'utf8');

	expect(auth).toContain('saml: false');
	expect(auth).toContain('oidc: false');
	expect(auth).toContain('github: false');
	expect(auth).toContain('scim: false');
	expect(api).not.toContain('/auth/');
	expect(existsSync(join(directory, 'src/bootstrap/auth.ts'))).toBe(false);
	expect(existsSync(join(directory, 'src/http/controllers/AuthController.ts'))).toBe(false);
});

test('SAML is an explicit complete React-cookie feature and honors negative flags and variants', () => {
	for (const auth of ['cookie', 'cookie-token']) {
		const { directory, plan } = generate([`--auth=${auth}`, '--saml']);

		expect(plan.decisions.saml).toBe(true);
		const config = readFileSync(join(directory, 'src/config/auth.ts'), 'utf8');

		const env = readFileSync(join(directory, '.env.example'), 'utf8');

		const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));

		expect(config).toContain('saml: true');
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
		expect(renderAuthConfig(disabled)).toContain('saml: false');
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

test('the template root of a published package is its dist directory', () => {
	const root = mkdtempSync(join(tmpdir(), 'strata-template-root-'));

	owned.push(root);
	mkdirSync(join(root, 'dist/templates'), { recursive: true });
	writeFileSync(join(root, 'dist/templates/tsconfig.json'), '{}');

	expect(resolveTemplateRoot(root)).toBe(join(root, 'dist/templates'));
	expect(resolveTemplateRoot(join(root, 'absent'))).toBe(join(root, 'absent/templates'));
});
