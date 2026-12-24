import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { createProjectEnvironment } from '../../packages/strata-starter/src/createEnvironment';
import { generateProject, resolveTemplateRoot } from '../../packages/strata-starter/src/generate';

import { fixtureLayers, parseFixtureArgs } from './starterFixture';

const repository = resolve(import.meta.dir, '../..');

/** Settings a capability needs before it can serve; the values are never used. */
const PROVIDERS = {
	GITHUB_CLIENT_ID: 'inventory-client',
	GITHUB_CLIENT_SECRET: 'inventory-client-secret',
	OIDC_ISSUER: 'http://127.0.0.1:8080',
	OIDC_CLIENT_ID: 'inventory-client',
	OIDC_CLIENT_SECRET: 'inventory-client-secret',
	SAML_IDP_SSO_URL: 'http://127.0.0.1:8081/sso',
	SAML_IDP_CERT: 'MIIB',
	SAML_SP_ENTITY_ID: 'inventory',
	SAML_ACS_URL: 'http://localhost:3000/auth/saml/acs',
	SAML_IDP_ISSUER: 'inventory-idp',
};

/** Resolve `@getstrata/*` to this repository's sources from any directory. */
export async function sourceTsconfig(directory: string): Promise<string> {
	const config = JSON.parse(await readFile(join(repository, 'tsconfig.json'), 'utf8'));

	const paths: Record<string, string[]> = config.compilerOptions.paths;

	for (const [alias, targets] of Object.entries(paths)) {
		paths[alias] = targets.map((target) => resolve(repository, target));
	}

	const path = join(directory, 'tsconfig.source.json');

	await writeFile(path, JSON.stringify(config));

	return path;
}

/** The pages compile against React, which this repository does not install: stand in for it. */
export async function stubReact(directory: string): Promise<void> {
	const stubs = {
		'react/jsx-runtime.js': 'export const jsx = () => null, jsxs = jsx, Fragment = null;',
		'react/jsx-dev-runtime.js': 'export const jsxDEV = () => null, Fragment = null;',
		'react/index.js': 'export default {};',
		'react-dom/server.js':
			'export const renderToString = () => "", renderToStaticMarkup = renderToString;',
		'qrcode.react/index.js': 'export const QRCodeSVG = () => null;',
	};

	for (const [path, source] of Object.entries(stubs)) {
		const target = join(directory, 'node_modules', path);

		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, source);
	}
}

/** Boots a generated application's route table and reports every route with its security options. */
export async function generatedRouteInventory(
	args: readonly string[],
): Promise<Record<string, unknown>> {
	const cache = join(repository, 'node_modules/.cache');

	await mkdir(cache, { recursive: true });

	const parent = await mkdtemp(join(cache, 'strata-inventory-'));

	const directory = join(parent, 'app');

	try {
		const layers = fixtureLayers(parseFixtureArgs(['inventory-app', ...args, '--yes']));

		const plan = generateProject({
			projectName: 'inventory-app',
			targetDir: directory,
			layers,
			templateRoot: resolveTemplateRoot(),
		});

		createProjectEnvironment(directory, 'inventory-app', plan);
		await stubReact(parent);

		const settings: Record<string, string> = {};

		for (const [, key = '', value = ''] of (
			await readFile(join(directory, '.env'), 'utf8')
		).matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)) {
			settings[key] = value.replace(/^(["'])(.*)\1$/, '$2');
		}

		for (const [key, value] of Object.entries(PROVIDERS)) {
			settings[key] ||= value;
		}

		const child = Bun.spawn(
			[
				process.execPath,
				'--no-env-file',
				`--tsconfig-override=${await sourceTsconfig(parent)}`,
				join(repository, 'tests/helpers/routeInventoryProbe.ts'),
			],
			{
				cwd: directory,
				env: { ...settings, PATH: process.env.PATH ?? '', APP_ENV: 'development' },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		const line = stdout.split('\n').find((entry) => entry.startsWith('ROUTE_INVENTORY '));

		if (code !== 0 || !line) {
			throw new Error(`Route inventory failed (${code}): ${stderr}${stdout}`);
		}

		return JSON.parse(line.slice('ROUTE_INVENTORY '.length));
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
}
