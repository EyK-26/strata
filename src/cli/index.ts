import { runCli } from '../../packages/strata-cli/src/runCli';

import { commands, contracts } from './register.ts';

await runCli({
	commands,
	contracts,
	allowBuiltinOverrides: true,
	skipBoot: true,
	exitProcess: true,
});
