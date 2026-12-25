import { afterEach, describe, expect, test } from 'bun:test';
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadAppCommands, resolveApp, runCli } from '@getstrata/cli';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { renderApplicationTs } from '../../../packages/strata-starter/src/renderBootstrap.ts';
import { restoreEnvVar } from '../../helpers/restoreEnv';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

import { captureConsole, repoRoot } from './helpers';

const tempDirectories: string[] = [];

afterEach(async () => {
	process.chdir(repoRoot);
	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

async function tempDir(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-cli-register-'));

	tempDirectories.push(directory);

	return directory;
}

function generateFromArgs(directory: string, argv: string[]): string {
	const flags = parseFixtureArgs(argv);

	const name = flags.projectName ?? 'app';

	generateProject({
		projectName: name,
		targetDir: join(directory, name),
		layers: fixtureLayers(flags),
		templateRoot: resolveTemplateRoot(),
	});

	return join(directory, name);
}

const PRODUCT_COMMANDS = [
	'make:model',
	'make:controller',
	'make:view',
	'make:module',
	'make:policy',
	'make:job',
	'make:listener',
	'make:request',
	'make:factory',
	'make:migration',
	'queue:work',
	'outbox:work',
	'queue:failed',
	'queue:retry',
	'queue:flush-failed',
	'queue:quarantined',
	'queue:forget-quarantined',
	'queue:flush-quarantined',
	'queue:recover-quarantined',
	'openapi:generate',
	'openapi:check',
	'schedule:list',
	'schedule:run',
] as const;

describe('the commands of a generated app', () => {
	test('come from the package: the app declares no command registry', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['cli-register', '--yes']);

		await expect(access(join(app, 'src/cli'))).rejects.toThrow();
		const config = await readFile(join(app, 'src/app.ts'), 'utf8');

		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
			scripts: Record<string, string>;
		};

		expect(config).toContain('export default defineApplication({');
		expect(pkg.scripts['queue:work']).toBeUndefined();
		expect(pkg.scripts['outbox:work']).toBe('strata outbox:work');
		expect(await readFile(join(app, 'src/db/migrations/0001_framework.ts'), 'utf8')).toContain(
			'createFrameworkSchemaMigration',
		);
	});

	test('a Redis app needs no transport configuration', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['cli-register-streams', '--queue', 'redis', '--yes']);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('QUEUE_DRIVER=redis');
		expect(env).not.toContain('QUEUE_REDIS_TRANSPORT');
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('Redis jobs need `bun run queue:work` in another terminal');
		expect(readme).not.toContain('The synchronous queue handles jobs inline');
	});

	test('user-auth generation names the account commands and provisions the admin claim table', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['admin-register', '--yes']);

		await symlink(join(repoRoot, 'node_modules'), join(app, 'node_modules'), 'dir');
		const commands = await loadAppCommands(await resolveApp(app));

		// The published CLI owns auth:provision-admin; the application only names its accounts.
		expect(commands).toEqual({});
		await expect(access(join(app, 'src/cli/initialAdmin.ts'))).rejects.toThrow();
		await expect(access(join(app, 'src/cli/encryptionRotation.ts'))).rejects.toThrow();
		expect(await readFile(join(app, 'src/app.ts'), 'utf8')).toContain('  auth,');
		// The framework derives initialAdmin from the auth config, and the schema creates the table.
		expect(await readFile(join(app, 'src/config/auth.ts'), 'utf8')).toContain('model: User');
	});

	test('without MFA the application keeps rotation but cannot provision an initial admin', () => {
		const plan = compileStarterFeatures(
			fixtureLayers(parseFixtureArgs(['--frontend=api', '--auth=token', '--email-verification'])),
		);

		expect(plan.decisions.initialAdmin).toBe(false);
		expect(renderApplicationTs('shop', plan)).toContain('  auth,');
	});

	test('loadAppCommands sees product CLI commands and help lists them', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'cli-register-help',
			'--frontend=api',
			'--queue=redis',
			'--yes',
		]);

		await symlink(join(repoRoot, 'node_modules'), join(app, 'node_modules'), 'dir');
		const previous = process.env.QUEUE_DRIVER;

		try {
			// As the generated .env sets it.
			process.env.QUEUE_DRIVER = 'redis';
			const resolved = await resolveApp(app);

			const commands = await loadAppCommands(resolved);

			// The published CLI provides every starter command.
			expect(Object.keys(commands)).toEqual([]);
			expect(resolved.application).toBe(join(app, 'src/app.ts'));

			const output = captureConsole();

			try {
				const code = await runCli({
					cwd: app,
					argv: ['help'],
					skipBoot: true,
					exitProcess: false,
				});

				expect(code).toBe(0);
			} finally {
				output.restore();
			}

			const help = output.logs.join('\n');

			for (const command of PRODUCT_COMMANDS.filter((name) => name !== 'make:view')) {
				expect(help).toContain(command);
			}

			expect(help).not.toContain('make:view');

			expect(help).toContain('queue:work');
			expect(help).toContain('outbox:work');
			expect(help).toContain('for workers, bun strata help queue:work');
			const readme = await readFile(join(app, 'README.md'), 'utf8');

			expect(readme).toContain('bun strata help');
			expect(readme).not.toContain('bunx strata');
			expect(await readFile(join(app, 'AGENTS.md'), 'utf8')).not.toContain('bunx strata');
			expect(readme).toContain('apps that publish no durable events do not need it');
			expect(readme).toContain('Redis jobs need');
			expect(help).toContain('make:module');
			expect(help).toContain('schedule:run');
			expect(help).not.toContain('coreProviders');
		} finally {
			restoreEnvVar('QUEUE_DRIVER', previous);
		}
	});

	test('queue:work fails closed without REDIS_URL before booting', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'cli-register-redis',
			'--frontend=api',
			'--queue=redis',
			'--yes',
		]);

		await symlink(join(repoRoot, 'node_modules'), join(app, 'node_modules'), 'dir');
		const configPath = join(app, 'tsconfig.json');

		const config = JSON.parse(await readFile(configPath, 'utf8'));

		const sourceConfig = JSON.parse(await readFile(join(repoRoot, 'tsconfig.json'), 'utf8'));

		const paths: Record<string, string[]> = {};

		for (const [key, values] of Object.entries(sourceConfig.compilerOptions.paths)) {
			paths[key] = (values as string[]).map((value) => join(repoRoot, value));
		}

		paths['@getstrata/core/database/migrations'] = [
			join(repoRoot, 'src/core/database/migrations/runner.ts'),
		];
		config.compilerOptions.paths = paths;
		await writeFile(configPath, JSON.stringify(config));
		await writeFile(
			join(app, 'queue-probe.ts'),
			`import assert from "node:assert/strict";
import { applicationCommands } from ${JSON.stringify(join(repoRoot, 'packages/strata-cli/src/applicationCommands.ts'))};
import { resolveApp } from "@getstrata/cli";
const queueWorkCommand = await applicationCommands(await resolveApp())["queue:work"]!();
import { bootApplication } from "@getstrata/bootstrap/application";
import app from "./src/app.ts";
await assert.rejects(queueWorkCommand(), {message:'QUEUE_DRIVER="redis" requires REDIS_URL to be set.'});
await assert.rejects(bootApplication(app,{mode:"worker"}), {message:'QUEUE_DRIVER="redis" requires REDIS_URL to be set.'});
console.log("missing-redis-before-application");
`,
		);
		const env: Record<string, string | undefined> = {
			...process.env,
			APP_ENV: 'local',
			NODE_ENV: 'test',
			// Never opened: the probe must reject before the Application is constructed.
			DATABASE_URL: 'postgres://strata@127.0.0.1:1/unopened_test',
			APP_DATABASE_URL: 'postgres://strata@127.0.0.1:1/unopened_test',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'redis',
			SESSION_SECRET: 'generator-contracts-fixed-fixture-secret',
		};

		delete env.REDIS_URL;
		const child = Bun.spawn([process.execPath, 'queue-probe.ts'], {
			cwd: app,
			env,
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 10000,
			killSignal: 'SIGKILL',
		});

		const [exit, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
		expect(stdout).toContain('missing-redis-before-application');
	});
});
