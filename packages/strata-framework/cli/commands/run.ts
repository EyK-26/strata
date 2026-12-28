import { resolve } from 'node:path';

import { spawnBun } from '../spawnBun.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';

async function run(
	app: StrataAppConfig,
	{ args, rest }: CommandInput,
	launch = spawnBun,
): Promise<void> {
	const code = await launch(app, [resolve(app.root, args.file ?? ''), ...rest]);

	if (code !== 0) {
		process.exitCode = code;
	}
}

export { run };
