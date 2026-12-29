import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/create-strata/src/generate.ts';

const tempDirectories: string[] = [];

afterEach(async () => {
	for (const directory of tempDirectories.splice(0)) {
		await rm(directory, { recursive: true, force: true });
	}
});

async function tempDir(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-sec-'));

	tempDirectories.push(directory);

	return directory;
}

function generateFromArgs(directory: string, argv: string[]): string {
	const flags = parseFlags(argv);

	const name = flags.directory ?? 'app';

	generateProject({
		projectName: name,
		targetDir: join(directory, name),
		flags,
		templateRoot: resolveTemplateRoot(),
	});

	return join(directory, name);
}

describe('starter security flows', () => {
	test('generated security configuration selects framework accounts and the account schema', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'sec-sql',
			'--frontend=react',
			'--api-tokens',
			'--workspaces',
			'--scim',
			'--yes',
		]);

		const auth = await readFile(join(app, 'src/config/auth.ts'), 'utf8');

		expect(auth).toContain('model: User');
		expect(auth).toContain('scim: true');
		expect(auth).toContain('registration: false');
		expect(await readFile(join(app, 'src/db/migrations/0002_account_schema.ts'), 'utf8')).toContain(
			'createAccountSchemaMigration',
		);
	});
});
