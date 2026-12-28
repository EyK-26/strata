import type { CommandInput, StrataAppConfig } from '../types.ts';

import { appRelativePath, scaffoldNameParts, writeScaffoldFile } from './scaffoldFile.ts';
import { scaffoldChoices, toKebabCase, toPascalCase } from './utils.ts';

async function run(_app: StrataAppConfig, { args }: CommandInput): Promise<void> {
	const parts = scaffoldNameParts(args.Name, 'make:task').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const task = toKebabCase(parts.join('-'));

	const workspaces = (await scaffoldChoices())?.workspaces;

	const content = `import type { ApplicationSchedule } from "@getstrata/framework/schedule";

export function register${name}(schedule: ApplicationSchedule): void {
  schedule.${workspaces ? 'forEachWorkspace' : 'task'}("@daily", "${task}", async ({ database, signal }) => {
    signal.throwIfAborted();

    // Replace this query with ${workspaces ? 'work for the selected workspace' : 'the scheduled work'}.
    await database.execute({ text: "SELECT 1", params: [] });
  });
}
`;

	const path = await writeScaffoldFile(
		['src', 'schedule', ...parts.slice(0, -1), `${name}.ts`],
		content,
		'Task',
	);

	console.log(`Created task: ${appRelativePath(path)}`);
	console.log(
		`Call register${name}(schedule) from src/schedule.ts, whose default export takes the schedule.`,
	);
}

export { run };
