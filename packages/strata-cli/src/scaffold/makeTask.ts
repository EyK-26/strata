import { appRelativePath, scaffoldArguments, writeScaffoldFile } from './scaffoldFile.ts';
import { scaffoldChoices, toKebabCase, toPascalCase } from './utils.ts';

async function makeTaskCommand(...args: string[]): Promise<void> {
	const parsed = scaffoldArguments('make:task', args);

	if (!parsed) {
		return;
	}

	const [input] = parsed;

	const parts = input.split('/').map(toPascalCase);

	const name = parts.at(-1) ?? '';

	const task = toKebabCase(parts.join('-'));

	const rls = (await scaffoldChoices())?.tenancy === 'rls';

	const content = `import type { ApplicationSchedule } from "@getstrata/bootstrap/schedule";

export function register${name}(schedule: ApplicationSchedule): void {
  schedule.${rls ? 'forEachTenant' : 'task'}("@daily", "${task}", async ({ database, signal }) => {
    signal.throwIfAborted();
    ${rls ? '// The database session is scoped to tenant.id.\n    void tenant;\n    ' : ''}// Replace this query with the scheduled work.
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
		`Call register${name}(schedule) from src/bootstrap/schedule.ts before returning the schedule.`,
	);
}

export { makeTaskCommand };
