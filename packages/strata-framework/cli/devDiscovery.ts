import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import type { StrataAppConfig } from './types.ts';

interface DevDiscoveryWatcher {
	readonly completion: Promise<void>;
	close(): Promise<void>;
}

type ScanDirectory = (root: string) => AsyncIterable<string>;

export function scanDirectory(root: string): AsyncIterable<string> {
	const glob = new Bun.Glob('**/*.{ts,tsx,js,jsx,mjs,cjs,json,css}');

	return glob.scan({ cwd: root, onlyFiles: true, followSymlinks: false });
}

async function discoverySnapshot(
	roots: readonly string[],
	signal: AbortSignal,
	scan: ScanDirectory,
	entries: readonly string[],
	watchEdits: boolean,
): Promise<string> {
	const files = new Set(entries);

	for (const root of roots) {
		if (signal.aborted) {
			break;
		}

		try {
			for await (const file of scan(root)) {
				if (signal.aborted) {
					break;
				}

				files.add(join(root, file));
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

	const paths = [...files].sort();

	if (!watchEdits) {
		return JSON.stringify(paths);
	}

	const revisions = await Promise.all(
		paths.map(async (path) => {
			try {
				const entry = await lstat(path, { bigint: true });

				// Not the change time: installing a package elsewhere links Bun's one copy of a file
				// once more, which changes that time in every project.
				return [path, entry.ino.toString(), entry.mtimeNs.toString(), entry.size.toString()];
			} catch (error) {
				if (
					error instanceof Error &&
					'code' in error &&
					['ENOENT', 'ENOTDIR'].includes(String(error.code))
				) {
					return [path];
				}

				throw error;
			}
		}),
	);

	return JSON.stringify(revisions);
}

function pause(signal: AbortSignal): Promise<void> {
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
	scan: ScanDirectory = scanDirectory,
): Promise<DevDiscoveryWatcher> {
	const watchEdits = app.server !== undefined;

	const entries = watchEdits
		? [app.server, app.application, join(app.root, '.env'), join(app.root, '.env.local')].filter(
				(path): path is string => path !== undefined,
			)
		: [];

	const defaults = watchEdits
		? [join(app.root, 'src'), join(app.root, 'resources')]
		: [
				join(app.root, 'src/jobs'),
				join(app.root, 'src/lang'),
				join(app.root, 'src/listeners'),
				join(app.root, 'src/models'),
				join(app.root, 'src/observers'),
				join(app.root, 'src/policies'),
				join(app.root, 'src/providers'),
				join(app.root, 'src/db/migrations'),
			];

	const roots = [...new Set([...defaults, join(app.root, 'src/modules')])];

	const controller = new AbortController();

	const stopping = AbortSignal.any([signal, controller.signal]);

	let previous = await discoverySnapshot(roots, stopping, scan, entries, watchEdits);

	let candidate = previous;

	const completion = (async () => {
		while (!stopping.aborted) {
			await pause(stopping);

			if (stopping.aborted) {
				break;
			}

			const current = await discoverySnapshot(roots, stopping, scan, entries, watchEdits);

			if (!stopping.aborted && current !== previous && (!watchEdits || current === candidate)) {
				previous = current;
				onChange();
			}

			candidate = current;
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
