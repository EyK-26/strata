/** `bun strata` command lines over an application whose boot the test supplies. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CommandInput } from '#cli/types';

import { runInEnvironment } from './commandLine';
import { writeFakeApplication } from './fakeApplication';

/** Each line runs the command's own handler, which boots what `boot` returns. */
function commandsOver(
	boot: (options: { readonly mode?: string; readonly environment?: unknown }) => unknown,
	environment: CommandInput['environment'] = Object.freeze({ ...process.env }),
) {
	return async (name: string, ...argv: readonly string[]): Promise<void> => {
		const root = await mkdtemp(join(tmpdir(), 'strata-operator-commands-'));

		const key = `strata.test.boot:${root}`;

		Reflect.set(globalThis, key, boot);

		try {
			await writeFile(
				join(root, 'application.mjs'),
				`export const boot = (options) => globalThis[${JSON.stringify(key)}](options);\n`,
			);
			const application = await writeFakeApplication(root, 'application.mjs');

			await runInEnvironment({ root, application }, name, argv, environment);
		} finally {
			Reflect.deleteProperty(globalThis, key);
			await rm(root, { recursive: true, force: true });
		}
	};
}

export { commandsOver };
