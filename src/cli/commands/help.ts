import { printHelp } from '@getstrata/cli';
import { scaffoldCommands } from '@getstrata/cli/scaffold';

import { commands, contracts } from '../register.ts';

function helpCommand(): void {
	printHelp(
		['dev', 'start', 'run <file>', ...Object.keys(scaffoldCommands), ...Object.keys(commands)],
		contracts,
	);
}

export { helpCommand };
