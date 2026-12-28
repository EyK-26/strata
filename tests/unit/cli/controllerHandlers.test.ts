import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeControllerCommand } from '../../helpers/scaffoldCommands';

const directories: string[] = [];

async function directory(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), 'strata-controller-contract-'));

	directories.push(path);

	return path;
}

afterEach(async () => {
	for (const path of directories.splice(0)) {
		await rm(path, { recursive: true, force: true });
	}
});

test('make:controller emits a class to write actions in', async () => {
	const root = await directory();

	const previous = process.cwd();

	try {
		process.chdir(root);
		await makeControllerCommand('Widgets/Report');
	} finally {
		process.chdir(previous);
	}

	const path = join(root, 'src/http/controllers/Widgets/ReportController.ts');

	const source = await readFile(path, 'utf8');

	expect(source).not.toContain('constructor(');
	const { ReportController } = await import(path);

	expect(Object.getOwnPropertyNames(ReportController.prototype)).toEqual(['constructor']);
});
