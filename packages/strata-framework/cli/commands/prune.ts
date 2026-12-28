/** `bun strata prune`: delete now what the schedule would, and say how much of each table went. */
import { bootCommand } from '../projectCommands.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';
import { withApplication } from '../withApplication.ts';

async function run(app: StrataAppConfig, { environment }: CommandInput): Promise<void> {
	await withApplication(
		() => bootCommand(app, environment),
		async (booted) => {
			for (const { table, count } of await booted.prune()) {
				console.log(`Deleted ${count} from ${table}.`);
			}
		},
	);
}

export { run };
