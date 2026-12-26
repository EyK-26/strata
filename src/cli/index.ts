import { runCli } from '#cli/runCli';

import { commands, contracts } from './register.ts';

await runCli({
	commands,
	contracts,
	allowBuiltinOverrides: true,
	skipBoot: true,
	exitProcess: true,
});
