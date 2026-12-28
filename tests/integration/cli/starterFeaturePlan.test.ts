import { afterEach, describe, expect, test } from 'bun:test';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/create-strata/src/generate.ts';
import { renderApplicationTs } from '../../../packages/create-strata/src/renderBootstrap.ts';
import { renderEnvExample } from '../../../packages/create-strata/src/renderEnvironment.ts';
import { renderHttpFiles } from '../../../packages/create-strata/src/renderHttp.ts';
import { exampleAppFlags } from '../../../scripts/exampleApps.ts';
import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema.ts';
import { installApplicationPackages } from '../../helpers/applicationPackages';
import { encryptionKeyring } from '../../helpers/encryptionKeyring.ts';
import { createIsolatedPostgres } from '../../helpers/isolatedPostgres';

const owned: string[] = [];

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), 'strata-feature-plan-'));

	owned.push(directory);

	return {
		projectName: 'app',
		targetDir: join(directory, 'app'),
		flags: {},
		templateRoot: resolveTemplateRoot(),
	};
}

afterEach(() => {
	for (const path of owned.splice(0)) {
		rmSync(path, { recursive: true, force: true });
	}
});

describe('starter feature compilation', () => {
	test('indexes the credential tables of the account schema for pruning', async () => {
		const statements: string[] = [];

		const db = { unsafe: async (sql: string) => statements.push(sql) && [] };

		await createAccountSchemaMigration('0001_account_schema', { rls: true }).up(db as never);

		const indexed = statements.join('\n');

		expect(indexed).toContain('ON sessions (user_id)');
		expect(indexed).toContain('ON api_tokens (expires_at, id) WHERE expires_at IS NOT NULL');
	});

	test.each(['github', 'oidc', 'saml'] as const)(
		'refuses %s on an API before creating even the output parent',
		(extra) => {
			const options = fixture();

			options.targetDir = join(options.targetDir, 'missing', 'app');
			options.flags = { frontend: 'api', [extra]: true };
			expect(() => generateProject(options)).toThrow(`leave out --frontend api or --${extra}`);
			expect(existsSync(join(options.targetDir, '..'))).toBe(false);
		},
	);

	test('supports new parent directories while exclusively acquiring the target', () => {
		const options = fixture();

		options.targetDir = join(options.targetDir, 'nested', 'app');
		generateProject(options);
		expect(existsSync(join(options.targetDir, 'src/app.ts'))).toBe(true);
		expect(() => generateProject(options)).toThrow('Output path already exists');
	});

	test('preserves existing output', () => {
		const options = fixture();

		mkdirSync(options.targetDir);
		writeFileSync(join(options.targetDir, 'sentinel'), 'user data');
		expect(() => generateProject(options)).toThrow('existing projects are never overwritten');
		expect(readFileSync(join(options.targetDir, 'sentinel'), 'utf8')).toBe('user data');
	});

	test('refuses dangling output symlinks', () => {
		const options = fixture();

		symlinkSync(join(options.targetDir, 'missing'), options.targetDir);
		expect(() => generateProject(options)).toThrow('Output path already exists');
		expect(lstatSync(options.targetDir).isSymbolicLink()).toBe(true);
	});

	test('removes partially copied output after renderer failure and permits a retry', () => {
		const options = fixture();

		const brokenTemplate = join(options.targetDir, '..', 'broken-template');

		mkdirSync(join(brokenTemplate, 'resources/js/layout.tsx'), { recursive: true });
		writeFileSync(join(brokenTemplate, 'partial.txt'), 'partially copied');
		expect(() => generateProject({ ...options, templateRoot: brokenTemplate })).toThrow();
		expect(existsSync(options.targetDir)).toBe(false);
		generateProject(options);
		expect(existsSync(join(options.targetDir, 'resources/js/pages/auth/login.tsx'))).toBe(true);
		const layout = readFileSync(join(options.targetDir, 'resources/js/layout.tsx'), 'utf8');

		expect(layout).toContain('export default function Layout');
		expect(existsSync(join(options.targetDir, 'frontend'))).toBe(false);
	});
});

describe('account routes and signing secrets', () => {
	test.each(['react', 'api'] as const)(
		'%s apps declare no account routes of their own',
		(frontend) => {
			const plan = decide({ ...exampleAppFlags('strata-team'), frontend });

			// Account routes are the framework's; the application's route files declare none.
			expect(Object.values(renderHttpFiles(plan)).join('\n')).not.toContain(
				'"/api/v1/auth/register"',
			);
			expect(renderEnvExample('app', plan).includes('\nSESSION_SECRET=')).toBe(plan.cookie);
		},
	);

	test('token API account flows receive a dedicated signed URL secret', async () => {
		const plan = decide({ frontend: 'api', scim: true });

		const env = renderEnvExample('app', plan);

		expect(env).toContain('SIGNED_URL_SECRET=dev-signed-url-secret-change-me-please-32ch');
		expect(env).not.toContain('\nSESSION_SECRET=');
		expect(env).not.toContain('\nCSRF_SECRET=');
		const { createAuthRuntimeConfig } = await import('../../../src/bootstrap/auth/runtimeConfig');

		const features = {
			cookie: false,
			token: true,
		};

		const options = {
			environment: {
				APP_ENV: 'production',
				API_TOKEN_DEFAULT_EXPIRY_DAYS: '30',
				TOKEN_HASH_PEPPER: 'fixture-owned-pepper',
			},
			production: true,
		};

		expect(() => createAuthRuntimeConfig(options, features)).toThrow('SIGNED_URL_SECRET');
		const configured = createAuthRuntimeConfig(
			{ ...options, signatureSecret: 'configured-dedicated-signing-secret' },
			features,
		);

		expect(configured.signatureSecret).toBe('configured-dedicated-signing-secret');
	});
});

test.each([false, true])(
	'generated route assembly includes enabled module builders (views=%s)',
	async (views) => {
		const options = fixture();

		options.flags = { frontend: views ? 'react' : 'api' };
		generateProject(options);
		await installApplicationPackages(options.targetDir);
		writeFileSync(
			join(options.targetDir, '.env'),
			readFileSync(join(options.targetDir, '.env.example')),
		);
		const moduleDirectory = join(options.targetDir, 'src/modules/owned');

		mkdirSync(moduleDirectory, { recursive: true });
		writeFileSync(
			join(moduleDirectory, 'index.ts'),
			`import { defineRoutes, get } from "#bootstrap/routes";
export const seen: string[] = [];
class Api { constructor() { seen.push("api"); } show() { return new Response("api"); } }
class Web { constructor() { seen.push("web"); } show() { return new Response("web"); } }
export default {
  name: "owned",
  routes: defineRoutes({ owned: get("/owned", [Api, "show"]) }),
  webRoutes: defineRoutes({ owned: get("/owned", [Web, "show"]) }),
};`,
		);
		const repository = join(import.meta.dir, '../../..');

		const config = JSON.parse(readFileSync(join(repository, 'tsconfig.json'), 'utf8'));

		for (const [alias, paths] of Object.entries(config.compilerOptions.paths)) {
			config.compilerOptions.paths[alias] = (paths as string[]).map((path) =>
				join(repository, path),
			);
		}

		config.compilerOptions.paths['#core/database/migrations/runner'] = [
			join(repository, 'src/core/database/migrations/runner.ts'),
		];
		writeFileSync(join(options.targetDir, 'source-tsconfig.json'), JSON.stringify(config));
		writeFileSync(
			join(options.targetDir, 'probe.ts'),
			`import {strict as assert} from "node:assert";
import {bootApplication} from "#bootstrap/application";
import definition from "./src/app.ts";
import {seen} from "./src/modules/owned/index.ts";
const app=await bootApplication(definition,{migrate:false});
try { assert.ok(app.routes["/api/v1/owned"]);assert.equal(Boolean(app.routes["/owned"]),${views});assert.deepEqual([...seen].sort(),${JSON.stringify(views ? ['api', 'web'] : ['api'])}); }
finally {await app.context.dispose();}
console.log("owned-route-assembly-pass");`,
		);
		const database = await createIsolatedPostgres('route_assembly');

		const child = Bun.spawn(
			[
				process.execPath,
				'--tsconfig-override',
				join(options.targetDir, 'source-tsconfig.json'),
				'probe.ts',
			],
			{
				cwd: options.targetDir,
				env: {
					...process.env,
					APP_ENV: 'local',
					FRONTEND_MODE: views ? 'react' : 'api',
					DATABASE_URL: database.url,
					APP_DATABASE_URL: database.url,
					KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
				},
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]).finally(() => database.drop());

		expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
		expect(stdout).toContain('owned-route-assembly-pass');
		expect(renderApplicationTs('shop', decide(options.flags))).toContain('defineApplication({');
	},
);
