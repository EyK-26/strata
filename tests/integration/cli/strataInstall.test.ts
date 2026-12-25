import { expect, test } from 'bun:test';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { installCommand } from '../../../packages/strata-cli/src/commands/install';
import { createProjectEnvironment } from '../../../packages/strata-starter/src/createEnvironment';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate';
import { sourceTsconfig, stubReact } from '../../helpers/generatedRouteInventory';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture';

const repository = resolve(import.meta.dir, '../../..');

const CAPABILITIES = ['api-tokens', 'passkeys', 'oidc', 'saml', 'scim', 'billing', 'webhooks'];

/** Routes billing and webhooks add, with what each answers to an anonymous, unsigned request. */
const INTEGRATION_ROUTES = {
	'POST /billing/webhooks/stripe': 401,
	'GET /api/v1/billing/subscription': 401,
	'GET /api/v1/webhooks': 401,
};

async function run(
	cwd: string,
	args: string[],
	settings: Record<string, string> = {},
): Promise<{ code: number; output: string }> {
	const child = Bun.spawn(args, {
		cwd,
		env: { ...settings, PATH: process.env.PATH ?? '', APP_ENV: 'development' },
		stdout: 'pipe',
		stderr: 'pipe',
	});

	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	return { code, output: `${stdout}${stderr}` };
}

/** The format check the generated CI runs, and the recommended lint rules, on a copy. */
async function expectClean(app: string): Promise<void> {
	// Both tools skip files under node_modules, where the application is.
	const copy = await mkdtemp(join(tmpdir(), 'strata-install-style-'));

	try {
		await cp(app, copy, { recursive: true });
		expect(await run(copy, [process.execPath, 'fmt', '--check'])).toMatchObject({ code: 0 });
		expect(
			await run(copy, [join(repository, 'node_modules/.bin/biome'), 'lint', 'src']),
		).toMatchObject({ code: 0 });
	} finally {
		await rm(copy, { recursive: true, force: true });
	}
}

/**
 * An application its developer has edited. The framework resolves to this checkout, which has
 * the optional packages, so `bun add` is recorded instead of run.
 */
test('strata install switches every capability on in an edited application', async () => {
	const cache = join(repository, 'node_modules/.cache');

	await mkdir(cache, { recursive: true });

	const parent = await mkdtemp(join(cache, 'strata-install-'));

	const app = join(parent, 'app');

	const read = (file: string) => readFile(join(app, file), 'utf8');

	// Generated outside node_modules, where the formatter create-strata runs skips every file.
	const generated = await mkdtemp(join(tmpdir(), 'strata-install-new-'));

	try {
		const plan = generateProject(
			{
				projectName: 'install-app',
				targetDir: join(generated, 'app'),
				layers: fixtureLayers(parseFixtureArgs(['install-app', '--yes'])),
				templateRoot: resolveTemplateRoot(),
			},
			'bun',
		);

		await cp(join(generated, 'app'), app, { recursive: true });

		createProjectEnvironment(app, 'install-app', plan);
		await stubReact(parent);

		await appendFile(join(app, 'src/routes/api.ts'), '// Mine.\nexport const marker = "kept";\n');

		const routes = await read('src/routes/web.ts');

		const home = 'home: get("/", ';

		expect(routes).toContain(home);
		await writeFile(
			join(app, 'src/routes/web.ts'),
			routes.replace(home, `mine: get("/mine", () => new Response("mine")),\n  ${home}`),
		);
		for (const file of ['README.md', 'resources/js/pages/home.tsx', 'src/app.ts']) {
			await appendFile(join(app, file), '\n// Edited.\n');
		}

		await writeFile(join(app, 'src/models/Note.ts'), 'export const note = "a model of my own";\n');

		const edited = [
			'src/routes/api.ts',
			'src/routes/web.ts',
			'README.md',
			'resources/js/pages/home.tsx',
			'src/models/Note.ts',
		];

		const before = await Promise.all(edited.map(read));

		const userModel = await read('src/models/User.ts');

		const tsconfig = await sourceTsconfig(parent);

		const config = JSON.parse(await readFile(tsconfig, 'utf8'));

		config.include = [join(app, 'src/**/*.ts')];
		config.exclude = [];
		config.compilerOptions.noEmit = true;
		await writeFile(tsconfig, JSON.stringify(config));

		// The application lists its own routes, so a name no route has does not compile.
		await writeFile(
			join(app, 'src/routeNames.ts'),
			`import type { UrlFor } from "@getstrata/bootstrap/routes";

export function names(url: UrlFor) {
  // @ts-expect-error No route has this name.
  url("missing");

  return url("home");
}
`,
		);

		const expectTypes = async () => {
			const checked = await run(repository, [
				process.execPath,
				'x',
				'--no-install',
				'tsc',
				'-p',
				tsconfig,
			]);

			// The routes import the pages, so this checks them too: every error left would be the
			// application's.
			expect(
				checked.output
					.split('\n')
					.filter((line) => line.startsWith('node_modules') && line.includes('/app/src/')),
			).toEqual([]);
			expect(checked.output).toBe('');
		};

		// A command boot reads the local settings; it needs no provider ones.
		const settings = async (): Promise<Record<string, string>> =>
			Object.fromEntries(
				[...(await read('.env')).matchAll(/^([A-Z][A-Z0-9_]*)=(.+)$/gm)].map(([, key, value]) => [
					key ?? '',
					(value ?? '').replace(/^(["'])(.*)\1$/, '$2'),
				]),
			);

		const statuses = async () => {
			const served = await run(
				app,
				[
					process.execPath,
					'--no-env-file',
					`--tsconfig-override=${tsconfig}`,
					join(repository, 'tests/helpers/installedRoutesProbe.ts'),
					...Object.keys(INTEGRATION_ROUTES),
				],
				{
					...(await settings()),
					DATABASE_URL: process.env.DATABASE_URL ?? '',
					REDIS_URL: process.env.REDIS_URL ?? '',
					STRIPE_WEBHOOK_SECRET: 'whsec_install_test',
					// What single sign-on needs to serve; nothing here calls a provider.
					OIDC_ISSUER: 'http://127.0.0.1:8080',
					OIDC_CLIENT_ID: 'install',
					OIDC_CLIENT_SECRET: 'install-secret',
					SAML_IDP_SSO_URL: 'http://127.0.0.1:8081/sso',
					SAML_IDP_CERT: 'MIIB',
					SAML_SP_ENTITY_ID: 'install',
					SAML_ACS_URL: 'http://localhost:3000/auth/saml/acs',
					SAML_IDP_ISSUER: 'install-idp',
				},
			);

			const line = served.output.split('\n').find((entry) => entry.startsWith('STATUSES '));

			expect(line ?? served.output).toStartWith('STATUSES ');

			return JSON.parse((line ?? '').slice('STATUSES '.length));
		};

		const added: string[] = [];

		const install = async (name: string) => {
			const lines: string[] = [];

			await installCommand(app, [name], {
				print: (line) => lines.push(line),
				add: async (dependency) => {
					added.push(dependency);
					const manifest = JSON.parse(await read('package.json'));

					const at = dependency.lastIndexOf('@');

					manifest.dependencies[dependency.slice(0, at)] = dependency.slice(at + 1);
					await writeFile(join(app, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

					return { exitCode: 0, output: '' };
				},
			});

			return lines;
		};

		expect(Object.values(await statuses())).toEqual([404, 404, 404]);

		for (const name of CAPABILITIES) {
			expect((await install(name))[0]).toBe(`Installed ${name}.`);
			await expectClean(app);
			await expectTypes();
		}

		expect(await statuses()).toEqual(INTEGRATION_ROUTES);

		const installed = [
			'src/config/auth.ts',
			'package.json',
			'.env',
			'.env.example',
			'src/app.ts',
			'src/db/migrations/0004_scim_schema.ts',
			'src/db/migrations/0005_billing_schema.ts',
			'src/db/migrations/0006_webhooks_schema.ts',
		];

		const first = await Promise.all(installed.map(read));

		for (const name of CAPABILITIES) {
			expect((await install(name))[0]).toBe(`${name}: nothing to change.`);
		}

		expect(await Promise.all(installed.map(read))).toEqual(first);
		expect(await Promise.all(edited.map(read))).toEqual(before);
		// The definition is edited where the capability goes and nowhere else.
		expect(await read('src/app.ts')).toEndWith('// Edited.\n');
		// SCIM's one addition to the users model.
		expect(await read('src/models/User.ts')).toBe(
			userModel
				.replace('  type ModelAttributes,', '  field,\n  type ModelAttributes,')
				.replace('({ fields: {} })', '({\n  fields: { tenant_id: field.number() },\n})'),
		);
		expect(added).toEqual(['@simplewebauthn/server@^14.2.1', '@node-saml/node-saml@^5.2.0']);

		const listed = await run(
			app,
			[
				process.execPath,
				'--no-env-file',
				`--tsconfig-override=${tsconfig}`,
				join(repository, 'packages/strata-cli/cli.ts'),
				'route:list',
			],
			await settings(),
		);

		expect(listed).toMatchObject({ code: 0 });
		for (const path of [
			'/mine',
			'/api/v1/auth/tokens',
			'/_strata/passkeys.js',
			'/auth/oidc',
			'/auth/saml',
			'/scim/v2/Users',
		]) {
			expect(listed.output).toContain(path);
		}

		// Restructured by its developer: the edit cannot apply, so the line is printed instead.
		const restructured = (await read('src/config/auth.ts'))
			.replace('export default defineAuth({', 'const settings = {')
			.replace(/\n\}\);\n$/, '\n};\n\nexport default defineAuth(settings);\n');

		await writeFile(join(app, 'src/config/auth.ts'), restructured);
		await expect(install('github')).rejects.toThrow(
			'Prepared github; it is not on yet. Set this inside defineAuth({ ... }) in src/config/auth.ts:  github: true,',
		);
		expect(await read('src/config/auth.ts')).toBe(restructured);
	} finally {
		await rm(parent, { recursive: true, force: true });
		await rm(generated, { recursive: true, force: true });
	}
}, 300_000);
