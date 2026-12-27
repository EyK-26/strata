import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describeScaffoldedApps } from '../../helpers/scaffoldedApp';

/** The arguments of each `bun strata make:*` line or code span of a generated guide. */
function quotedCommands(guide: string): string[] {
	const quoted = [...guide.matchAll(/(?:^|`)bun strata (make:[^`\n]+)/gm)].map(
		([, command = '']) => command,
	);

	// A command written as plain prose would be missed, and so go untried.
	expect(quoted.length).toBe(guide.split('bun strata make:').length - 1);

	return quoted;
}

describeScaffoldedApps('the make commands of the generated guides', (project) => {
	test('each runs in a new application, and the result type-checks', async () => {
		const commands = new Set<string>();

		for (const guide of ['AGENTS.md', 'README.md']) {
			const text = await readFile(join(project.app.directory, guide), 'utf8');

			for (const command of quotedCommands(text)) {
				commands.add(command);
			}
		}

		expect(commands.size).toBeGreaterThan(5);

		for (const command of commands) {
			await project.succeed(...command.split(' ').map((part) => part.replaceAll('"', '')));
		}

		await project.typeCheck();
	}, 120_000);
});
