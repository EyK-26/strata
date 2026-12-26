import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

type Hook = (model: { get(key: string): unknown }) => void;

interface FixtureHooks {
	created?: Hook;
	updated?: Hook;
	deleted?: Hook;
}

const SOURCE = `import { defineObserver } from "@getstrata/framework/listeners";
import { User } from "../models/User";

export const hooks: Record<string, ((model: User) => void) | undefined> = {};

export default defineObserver(User, {
  created: (user) => hooks.created?.(user),
  updated: (user) => hooks.updated?.(user),
  deleted: (user) => hooks.deleted?.(user),
});
`;

/** An observer of the generated app's users whose hooks the test sets while it runs. */
export async function fixtureUserObserver(app: string): Promise<FixtureHooks> {
	const path = join(app, 'src/observers/FixtureObserver.ts');

	await mkdir(join(app, 'src/observers'), { recursive: true });
	await writeFile(path, SOURCE);

	const { hooks } = await import(path);

	return hooks;
}
