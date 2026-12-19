import { runCli } from '@getstrata/cli';

import { commands, contracts } from './register.ts';

await runCli({
	commands,
	contracts,
	allowBuiltinOverrides: true,
	skipBoot: true,
	exitProcess: true,
});
