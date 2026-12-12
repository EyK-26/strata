import { existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type FrontendMode, parseFrontendMode } from '../../config/frontend';

interface NewCommandPaths {
	/** Root holding the in-place API scaffold tree. */
	templateRoot: string;
	/** create-strata generator used when a project name is given. */
	starterGenerate: string;
}

const DEFAULT_NEW_COMMAND_PATHS: NewCommandPaths = {
	templateRoot: join(import.meta.dir, '../../../templates/scaffold'),
	starterGenerate: join(import.meta.dir, '../../../packages/strata-starter/src/generate.ts'),
};

type ScaffoldTemplate = FrontendMode;

function parseTemplateMode(value: string | undefined): ScaffoldTemplate {
	return parseFrontendMode(value);
}

function parseArgs(args: string[]): { template: ScaffoldTemplate; envPath: string } {
	let template: ScaffoldTemplate = 'api';

	let envPath = join(process.cwd(), '.env');

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];

		if (!arg) {
			continue;
		}

		if (arg === '--frontend' || arg === '--template' || arg === '--env') {
			const value = args[++index];

			if (!value || value.startsWith('-')) {
				throw new Error(`Missing value for ${arg}.`);
			}

			if (arg === '--env') {
				envPath = join(process.cwd(), value);
			} else {
				template = parseTemplateMode(value);
			}

			continue;
		}

		if (arg.startsWith('--frontend=')) {
			template = parseFrontendMode(arg.slice('--frontend='.length));
			continue;
		}

		if (arg.startsWith('--template=')) {
			template = parseTemplateMode(arg.slice('--template='.length));
			continue;
		}

		if (arg.startsWith('--env=')) {
			envPath = join(process.cwd(), arg.slice('--env='.length));
			continue;
		}

		throw new Error(`Unsupported new option: ${arg}.`);
	}

	return { template, envPath };
}

async function upsertEnvValue(envPath: string, key: string, value: string): Promise<void> {
	const line = `${key}=${value}`;

	const sourcePath = existsSync(envPath) ? envPath : join(process.cwd(), '.env.example');

	const contents = existsSync(sourcePath) ? await readFile(sourcePath, 'utf8') : '';

	const pattern = new RegExp(`^${key}=.*$`, 'm');

	if (pattern.test(contents)) {
		await writeFile(envPath, contents.replace(pattern, line));

		return;
	}

	const separator = contents.length > 0 && !contents.endsWith('\n') ? '\n' : '';

	await writeFile(envPath, `${contents}${separator}${line}\n`);
}

async function copyTemplateTree(sourceRoot: string, targetRoot: string): Promise<void> {
	const { readdirSync } = await import('node:fs');

	if (!existsSync(sourceRoot)) {
		return;
	}

	for (const entry of readdirSync(sourceRoot, { withFileTypes: true })) {
		const sourcePath = join(sourceRoot, entry.name);

		const targetPath = join(targetRoot, entry.name);

		if (entry.isDirectory()) {
			await mkdir(targetPath, { recursive: true });
			await copyTemplateTree(sourcePath, targetPath);
			continue;
		}

		if (existsSync(targetPath)) {
			continue;
		}

		await mkdir(join(targetPath, '..'), { recursive: true });
		await copyFile(sourcePath, targetPath);
	}
}

function firstPositional(args: string[]): string | undefined {
	const valueFlags = new Set([
		'--frontend',
		'--database',
		'--auth',
		'--tenancy',
		'--cache',
		'--queue',
		'--mail',
		'--docker-services',
		'--template',
		'--env',
	]);

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];

		if (!arg) {
			continue;
		}

		if (valueFlags.has(arg)) {
			index += 1;
			continue;
		}

		if (arg.startsWith('-')) {
			continue;
		}

		return arg;
	}

	return undefined;
}

async function newCommand(...args: string[]): Promise<void> {
	await runNewCommand(DEFAULT_NEW_COMMAND_PATHS, args);
}

async function runNewCommand(paths: NewCommandPaths, args: string[]): Promise<void> {
	const { templateRoot, starterGenerate } = paths;

	const projectName = firstPositional(args);

	if (projectName) {
		if (!existsSync(starterGenerate)) {
			console.error(
				`Creating a new directory uses create-strata. Run: bunx create-strata ${projectName}`,
			);
			process.exit(1);
		}

		const { runCreateStrata } = await import(starterGenerate);

		const code = await runCreateStrata(args);

		if (code !== 0) {
			process.exit(code);
		}

		return;
	}

	const { template, envPath } = parseArgs(args);

	if (template === 'react') {
		const renderer = join(process.cwd(), 'resources/js/render.tsx');

		if (!existsSync(renderer) || !statSync(renderer).isFile()) {
			throw new Error(
				'React pages require resources/js/render.tsx. Create a React app with: bunx create-strata <name> --frontend=react',
			);
		}
	} else {
		await copyTemplateTree(join(templateRoot, 'api'), process.cwd());
	}

	await upsertEnvValue(envPath, 'FRONTEND_MODE', template);

	console.log(`Frontend mode set to "${template}" in ${envPath}.`);

	if (template === 'react') {
		console.log('Server React pages enabled:');
		console.log('- resources/js/Pages/ (server-rendered React pages)');
		console.log('- resources/js/render.tsx (application-owned page renderer)');
		console.log('\nRestart the app after changing FRONTEND_MODE.');

		return;
	}

	console.log('API-only mode enabled. Web routes and view rendering are disabled.');
	console.log('- See docs/API.md scaffold notes from templates/scaffold/api/');
}

export type { NewCommandPaths };
export { newCommand, parseFrontendMode, parseTemplateMode, runNewCommand };
