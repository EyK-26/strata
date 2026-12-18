import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';

import { validateEnv } from '@getstrata/core/config/envSchema';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { frameworkEnvSchema } from '../../../src/bootstrap/env.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

/** The assignments a generated .env.example sets, as boot would read them. */
function envAssignments(text: string): Record<string, string> {
	return Object.fromEntries(
		[...text.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map(([, name, value]) => [name, value]),
	);
}

test('384 renderer fixtures produce consistent, parseable output', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-sanity-matrix-')),
		app = join(root, 'app');

	let cases = 0,
		parsed = 0;

	const failures: unknown[] = [];

	async function files(dir: string): Promise<string[]> {
		const es = await readdir(dir, { withFileTypes: true });

		return (
			await Promise.all(
				es.map((e) =>
					e.isDirectory() ? files(join(dir, e.name)) : Promise.resolve([join(dir, e.name)]),
				),
			)
		).flat();
	}

	try {
		for (const frontend of ['react', 'api']) {
			for (const auth of [
				'headers',
				'cookie',
				'token',
				'jwt',
				'cookie-token',
				'cookie-token-jwt',
			]) {
				for (const tenancy of ['none', 'rls']) {
					for (const extras of [false, true]) {
						for (const cache of ['array', 'redis']) {
							for (const queue of ['sync', 'redis']) {
								for (const mail of ['log', 'smtp']) {
									const flags = [
										`--frontend=${frontend}`,
										`--auth=${auth}`,
										`--tenancy=${tenancy}`,
										`--cache=${cache}`,
										`--queue=${queue}`,
										`--mail=${mail}`,
										'--docker',
										...(extras
											? [
													'--mfa',
													'--email-verification',
													'--scim',
													'--metrics',
													'--oauth-github',
													'--oidc',
													'--saml',
													'--billing',
													'--webhooks',
												]
											: []),
									];

									const label = [
										frontend,
										auth,
										tenancy,
										extras ? 'extras' : 'base',
										cache,
										queue,
										mail,
									].join('/');

									try {
										const warn = console.warn;

										console.warn = () => {};
										let layers: ReturnType<typeof fixtureLayers>;

										try {
											layers = fixtureLayers(parseFixtureArgs(flags));
										} finally {
											console.warn = warn;
										}
										// Each matrix case owns and clears this fixture path explicitly.
										await rm(app, { recursive: true, force: true });
										generateProject({
											projectName: 'sanity-app',
											targetDir: app,
											layers,
											templateRoot: resolveTemplateRoot(),
										});
										const env = await readFile(join(app, '.env.example'), 'utf8');

										// The driver is fixed by the generated database module, never by the env.
										expect(env).not.toContain('DB_CONNECTION');
										// Every generated environment boots past the framework's validation.
										validateEnv(frameworkEnvSchema, envAssignments(env));
										expect(env).not.toContain('TENANCY_DRIVER=');
										expect(await readFile(join(app, 'src/config/app.ts'), 'utf8')).toContain(
											`"tenancy": "${tenancy}"`,
										);
										const cookie = auth.startsWith('cookie'),
											users = auth !== 'headers';

										expect(existsSync(join(app, 'src/models/User.ts'))).toBe(users);
										expect(existsSync(join(app, 'src/models/ApiToken.ts'))).toBe(
											auth.includes('token'),
										);
										expect(existsSync(join(app, 'frontend'))).toBe(false);
										expect(existsSync(join(app, 'resources/js/Pages/Home.tsx'))).toBe(
											frontend === 'react',
										);
										expect(existsSync(join(app, 'resources/js/Pages/Auth/Login.tsx'))).toBe(
											frontend === 'react' && cookie,
										);
										expect(envAssignments(env).FEATURE_MFA).toBe(
											extras && (cookie || auth === 'token') ? 'true' : undefined,
										);
										expect(envAssignments(env).FEATURE_EMAIL_VERIFICATION).toBe(
											extras && users ? 'true' : undefined,
										);
										// The framework enforces both unless "false"; the config every
										// environment reads, a container included, states the app's choice.
										const { default: config } = await import(
											join(app, `src/config/app.ts?matrix=${crypto.randomUUID()}`)
										);

										expect(config.defaults).toMatchObject({
											FEATURE_MFA: String(extras && (cookie || auth === 'token')),
											FEATURE_EMAIL_VERIFICATION: String(extras && users),
										});

										// Parse representative generated source per distinct core/extras shape. Infrastructure cross-product still checks env/Compose consistency.
										if (cache === 'array' && queue === 'sync' && mail === 'log') {
											for (const path of await files(app)) {
												if (!/\.(ts|tsx)$/.test(path) || path.endsWith('.d.ts')) {
													continue;
												}

												const content = await readFile(path, 'utf8'),
													transpiler = new Bun.Transpiler({
														loader: extname(path) === '.tsx' ? 'tsx' : 'ts',
													});

												transpiler.transformSync(content);
												parsed++;
												for (const item of transpiler.scanImports(content)) {
													if (item.path.startsWith('.')) {
														const target = join(dirname(path), item.path);

														expect(
															['', '.ts', '.tsx', '.js', '.css', '/index.ts', '/index.tsx'].some(
																(s) => existsSync(target + s),
															),
															`Missing relative import ${path}: ${item.path}`,
														).toBe(true);
													}
												}
											}
										}

										const compose = existsSync(join(app, 'docker-compose.yml'))
											? await readFile(join(app, 'docker-compose.yml'), 'utf8')
											: '';

										for (const service of ['postgres', 'redis', 'mailpit']) {
											const needed =
												service === 'postgres' ||
												(service === 'redis' && (cache === 'redis' || queue === 'redis')) ||
												(service === 'mailpit' && mail === 'smtp');

											expect(
												new RegExp(`^  ${service}:`, 'm').test(compose),
												`${service} selection mismatch`,
											).toBe(needed);
										}

										cases++;
									} catch (e) {
										failures.push({
											label,
											error: e instanceof Error ? e.message : String(e),
										});
									}
								}
							}
						}
					}
				}
			}
		}

		expect(failures).toEqual([]);
		expect(cases).toBe(384);
		expect(parsed).toBeGreaterThan(0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 120000);
