import { printHelp } from '@getstrata/cli';

import { commands } from '../register.ts';

function helpCommand(): void {
	printHelp(['dev', 'start', 'run <file>', ...Object.keys(commands)]);
}

export { helpCommand };
