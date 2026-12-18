import { COMMAND_DEFINITIONS, commandContract } from '../commandDefinitions.ts';
import type { CommandContracts } from '../types.ts';

/** Commands the published CLI registers, and the starter's generated application commands. */
const descriptions: Readonly<Record<string, string>> = Object.fromEntries(
	COMMAND_DEFINITIONS.map(({ name, description }) => [name, description]),
);

/** Every command accepts it; a failure otherwise prints only the error's message. */
const VERBOSE_HELP =
	'Add --verbose to any command to print the full error, with its causes and stack, when it fails.';

function printHelp(commandNames: string[], contracts?: CommandContracts): void {
	const unique = [...new Set(commandNames)].sort();

	const list = unique
		.map((name) => {
			const command = name.split(' ')[0] ?? name;

			const description =
				commandContract(command, contracts)?.description ?? 'Application-defined command';

			return `- ${name} — ${description}`;
		})
		.join('\n');

	const workers = unique.filter((name) => name === 'queue:work' || name === 'outbox:work');

	const guidance = workers.length
		? `\n\nBackground workers are explicit. Run ${workers.map((name) => `bun strata ${name}`).join(' and ')} in separate terminals when your app uses those mechanisms. Use the same application configuration as HTTP. dev/start do not start workers. Idle polling is normal; startup output is not a dependency health check.`
		: '';

	console.log(`Available commands:\n${list}${guidance}\n\n${VERBOSE_HELP}`);
}

export { descriptions as publishedCommandDescriptions, printHelp, VERBOSE_HELP };
