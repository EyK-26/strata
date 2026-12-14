import { printHelp } from '@getstrata/cli';
import { scaffoldCommands } from '@getstrata/cli/scaffold';

import { commands } from '../register.ts';

function helpCommand(): void {
	printHelp([
		'dev',
		'start',
		'run <file>',
		...Object.keys(scaffoldCommands),
		...Object.keys(commands),
	]);
}

export { helpCommand };
