/** Stands in for `#bootstrap/application` under the applications of `writeFakeApplication`. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface FakeDefinition {
	boot(options: Record<string, unknown>): unknown;
	loadAppModules?(): unknown;
}

type BootOptions = { mode: string; environment?: unknown };

export async function serveApplication(start: () => unknown): Promise<void> {
	await start();
}

export async function buildApplication(application: FakeDefinition, { root }: { root: string }) {
	const start = application.boot;

	const server = join(root, 'server.ts');

	return {
		...application,
		boot: async (options: BootOptions) => {
			if (options.mode === 'http' && existsSync(server)) {
				return import(pathToFileURL(server).href);
			}

			const seed = (run: (context: object) => unknown) => run({ environment: options.environment });

			const booted = Object(await start({ migrate: false, ...options }));

			// As a real boot: its context's dispose is a stop of its application.
			const stopped = {
				stop: async () => {
					await booted.context?.dispose?.();

					return { successful: true, snapshot: { errors: [] } };
				},
			};

			return { seed, application: stopped, ...booted };
		},
		loadModules: application.loadAppModules ?? (() => []),
		settings: (environment: object) => environment,
	};
}
