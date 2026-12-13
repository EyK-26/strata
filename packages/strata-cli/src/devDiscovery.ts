import { join, resolve } from 'node:path';

import type { StrataAppConfig } from './types.ts';

interface DevDiscoveryWatcher {
	readonly completion: Promise<void>;
	close(): Promise<void>;
}

async function discoverySnapshot(roots: readonly string[], signal: AbortSignal): Promise<string> {
	const files: string[] = [];

	for (const root of roots) {
		if (signal.aborted) {
			break;
		}

		try {
			const glob = new Bun.Glob('**/*.{ts,tsx,js,jsx,mjs,cjs}');

			for await (const file of glob.scan({ cwd: root, onlyFiles: true, followSymlinks: false })) {
				if (signal.aborted) {
					break;
				}

				files.push(join(root, file));
			}
		} catch (error) {
			// A discovery directory may not exist until the first make:* command.
			if (
				!error ||
				typeof error !== 'object' ||
				!('code' in error) ||
				!['ENOENT', 'ENOTDIR'].includes(String(error.code))
			) {
				throw error;
			}
		}
	}

	return JSON.stringify(files.sort());
}

function pause(signal: AbortSignal): Promise<void> {
	if (signal.aborted) {
		return Promise.resolve();
	}

	return new Promise((done) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', finish);
			done();
		};

		const timer = setTimeout(finish, 150);

		signal.addEventListener('abort', finish, { once: true });
	});
}

/** One joined task scans explicit discovery roots, without per-file watchers. */
async function watchDevDiscovery(
	app: StrataAppConfig,
	onChange: () => void,
	signal: AbortSignal,
): Promise<DevDiscoveryWatcher> {
	const roots = [
		...new Set([
			join(app.root, 'src/jobs'),
			join(app.root, 'src/listeners'),
			resolve(app.root, app.modulesDirectory ?? 'src/modules'),
			join(app.root, 'src/db/migrations'),
		]),
	];

	const controller = new AbortController();

	const stopping = AbortSignal.any([signal, controller.signal]);

	let previous = await discoverySnapshot(roots, stopping);

	const completion = (async () => {
		while (!stopping.aborted) {
			await pause(stopping);

			if (stopping.aborted) {
				break;
			}

			const current = await discoverySnapshot(roots, stopping);

			if (!stopping.aborted && current !== previous) {
				previous = current;
				onChange();
			}
		}
	})();

	// The owner observes completion separately and joins it during close.
	void completion.catch(() => {});

	return {
		completion,
		async close() {
			controller.abort();
			await completion.catch(() => {});
		},
	};
}

export type { DevDiscoveryWatcher };
export { watchDevDiscovery };
