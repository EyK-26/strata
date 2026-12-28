import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/create-strata/src/generate.ts';
import { renderAuthConfig } from '../../../packages/create-strata/src/renderAuth.ts';
import { publicAuthFlags } from '../../helpers/starterFixture.ts';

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

	const flags = parseFlags(['app', '--yes', ...args]);

	const plan = generateProject({
		projectName: 'app',
		targetDir: directory,
		flags,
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

	const config = readFileSync(join(directory, 'src/app.ts'), 'utf8');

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
});

test('SAML is an explicit complete React-cookie feature and stays off unless asked for', () => {
	for (const auth of ['cookie', 'cookie-token'] as const) {
		const { directory, plan } = generate([...publicAuthFlags(auth), '--saml']);

		expect(plan.extras.saml).toBe(true);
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
		const disabled = decide(parseFlags(publicAuthFlags(auth)));

		expect(disabled.extras.saml).toBe(false);
		expect(renderAuthConfig(disabled)).toContain('saml: false');
	}

	expect(() => decide({ frontend: 'api', saml: true })).toThrow('leave out --frontend api');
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
			test: 'bun test --timeout=30000',
			format: 'bun fmt',
			'format:check': 'bun fmt --check',
		});
		expect(readFileSync(join(first.directory, '.editorconfig'), 'utf8')).toContain('root = true');
		expect(subprocess).not.toHaveBeenCalled();
	} finally {
		subprocess.mockRestore();
	}
});

test('the template root of a published package is its dist directory', () => {
	const root = mkdtempSync(join(tmpdir(), 'strata-template-root-'));

	owned.push(root);
	mkdirSync(join(root, 'dist/templates'), { recursive: true });
	writeFileSync(join(root, 'dist/templates/tsconfig.json'), '{}');

	expect(resolveTemplateRoot(root)).toBe(join(root, 'dist/templates'));
	expect(resolveTemplateRoot(join(root, 'absent'))).toBe(join(root, 'absent/templates'));
});
