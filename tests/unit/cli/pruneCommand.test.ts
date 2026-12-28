import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applicationCommands } from '#cli/applicationCommands';

import { writeFakeApplication } from './fakeApplication';
import { captureConsole } from './helpers';

test('prune counts what it deleted by table and stops the application', async () => {
	const root = await mkdtemp(join(tmpdir(), 'strata-prune-cli-'));

	const output = captureConsole();

	try {
		await writeFile(
			join(root, 'application.mjs'),
			`
export function boot({ mode }) {
	if (mode !== 'command') throw new Error('unexpected boot mode');
	return {
		application: { stop: async () => { console.log('stopped'); return { successful: true }; } },
		prune: async () => [{ table: 'sessions', count: 3 }, { table: 'failed_job', count: 0 }],
	};
}
`,
		);

		const commands = applicationCommands({
			root,
			application: await writeFakeApplication(root, 'application.mjs'),
		});

		await (
			await commands.prune?.()
		)?.();

		expect(output.logs).toEqual([
			'Deleted 3 from sessions.',
			'Deleted 0 from failed_job.',
			'stopped',
		]);
	} finally {
		output.restore();
		await rm(root, { recursive: true, force: true });
	}
});
