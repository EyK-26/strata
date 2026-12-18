import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '@getstrata/cli';

import {
	printHelp,
	publishedCommandDescriptions,
} from '../../../packages/strata-cli/src/commands/help';
import { scaffoldCommands } from '../../../packages/strata-cli/src/scaffold';
import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan';
import { renderCliRegisterTs } from '../../../packages/strata-starter/src/renderCli';
import { commands, contracts } from '../../../src/cli/register';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture';

import { captureConsole } from './helpers';

describe('repository CLI help', () => {
	test('lists the published commands with the repository ones', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-repository-help-'));

		const output = captureConsole();

		try {
			expect(
				await runCli({ cwd: root, commands, contracts, argv: ['help'], exitProcess: false }),
			).toBe(0);
		} finally {
			output.restore();
			await rm(root, { force: true, recursive: true });
		}

		expect(output.logs).toHaveLength(1);
		expect(output.logs[0]).toContain('Available commands:');
		for (const command of [
			'dev',
			'start',
			'run',
			'new',
			'route:list',
			'openapi:check',
			'migrate:status',
			...Object.keys(scaffoldCommands),
		]) {
			expect(output.logs[0]).toContain(`- ${command} —`);
		}
	});
});

describe('published CLI worker discovery', () => {
	test('explains registered workers without starting or loading them', () => {
		const output = captureConsole();

		try {
			printHelp(['dev', 'start', 'queue:work', 'outbox:work', 'queue:work']);
			expect(output.logs).toHaveLength(1);
			const help = output.logs.join('\n');

			expect(help).toContain('Poll Redis for queued jobs; requires REDIS_URL');
			expect(help).toContain('Poll SQL for durable listener deliveries');
			expect(help).toContain('dev/start do not start workers');
			expect(help).toContain('same application configuration');
			expect(help).toContain('not a dependency health check');
			expect(help.match(/^- queue:work/gm)).toHaveLength(1);
		} finally {
			output.restore();
		}
	});
	test.each([
		['dev', 'start'],
		['dev', 'queue:work'],
	])('only mentions available mechanisms: %s %s', (first, second) => {
		const commands = [first, second];

		const output = captureConsole();

		try {
			printHelp(commands);
			expect(output.logs[0]).not.toContain('outbox');

			if (!commands.includes('queue:work')) {
				expect(output.logs[0]).not.toContain('Redis');
				expect(output.logs[0]).not.toContain('Background workers');
			}
		} finally {
			output.restore();
		}
	});
});

test('every shipped command has a description and custom commands remain visible', () => {
	const names = [
		'help',
		'dev',
		'start',
		'run',
		'migrate',
		'migrate:fresh',
		'migrate:status',
		'migrate:rollback',
		'outbox:work',
		'auth:provision-admin',
		...Object.keys(scaffoldCommands),
		...Object.keys(commands),
	];

	const output = captureConsole();

	try {
		printHelp(names, contracts);
		const lines = (output.logs[0] ?? '').split('\n');

		for (const name of new Set(names)) {
			const line = lines.find((candidate) => candidate.startsWith(`- ${name} — `));

			expect(line).toBeDefined();
			expect(line).not.toContain('Application-defined command');
		}

		printHelp(['custom:command']);
		expect(output.logs[1]).toContain('- custom:command — Application-defined command');
	} finally {
		output.restore();
	}
});

test('published help describes exactly the commands a generated application registers', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-help-registry-'));

	const sentinel = 'throw new Error("help must not import application entries");';

	const output = captureConsole();

	try {
		await mkdir(join(root, 'src/cli'), { recursive: true });
		await writeFile(
			join(root, 'strata.config.ts'),
			`export default {
			application: './sentinel.ts', schedule: './sentinel.ts', preload: './sentinel.ts',
			migrate: './sentinel.ts', fresh: './sentinel.ts', migrateStatus: './sentinel.ts', rollback: './sentinel.ts',
		};`,
		);
		await writeFile(join(root, 'sentinel.ts'), sentinel);
		await writeFile(join(root, 'src/cli/initialAdmin.ts'), sentinel);
		await writeFile(
			join(root, 'src/cli/register.ts'),
			renderCliRegisterTs(
				compileStarterFeatures(fixtureLayers(parseFixtureArgs(['--frontend=api', '--yes']))),
			),
		);

		expect(await runCli({ cwd: root, exitProcess: false, argv: ['help'] })).toBe(0);
		const listed = [...(output.logs.at(-1) ?? '').matchAll(/^- (\S+) — (.*)$/gm)];

		expect(
			listed.filter(([, , description]) => description === 'Application-defined command'),
		).toEqual([]);
		expect(new Set(listed.map(([, name]) => name))).toEqual(
			new Set(Object.keys(publishedCommandDescriptions)),
		);
	} finally {
		output.restore();
		await rm(root, { force: true, recursive: true });
	}
});
