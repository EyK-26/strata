import { runCli } from '@getstrata/cli';

import { commands, contracts } from './register.ts';

await runCli({
	commands,
	contracts,
	skipBoot: true,
	exitProcess: true,
});
