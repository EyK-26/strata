/** Reports changes of the files a running application was built from. */
import { existsSync, type FSWatcher, watch, type WatchListener } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

const FOLDERS = ['src', 'resources'];

const ENVIRONMENT_FILES = ['.env', '.env.local'];

const EXTENSIONS = 'ts,tsx,js,jsx,mjs,cjs,json,css';

const SOURCE_FILE = new RegExp(`\\.(${EXTENSIONS.replaceAll(',', '|')})$`);

/** A save is often several events; they are reported once they have stopped. */
const QUIET_MS = 100;

const POLL_MS = 1_000;

/** The errors of a system that watches no more, with the setting that limits it. */
const WATCH_LIMITS: Readonly<Record<string, string>> = {
	ENOSPC: 'fs.inotify.max_user_watches',
	EMFILE: 'fs.inotify.max_user_instances or the open file limit',
};

interface WatchOptions {
	/** Read the files' metadata once a second, for folders that send no events. */
	readonly poll?: boolean;
	/** Watching ended with an error. */
	readonly failed: (error: unknown) => void;
}

function watchFailure(error: unknown): unknown {
	const limit = WATCH_LIMITS[String(Reflect.get(Object(error), 'code'))];

	return limit
		? new Error(
				`Cannot watch for changes because a system limit is reached (${limit}): raise it or set STRATA_WATCH=poll.`,
			)
		: error;
}

/** Editors keep hidden files beside the one being edited. A name without a dot may be a folder. */
function isSource(path: string): boolean {
	const segments = path.split(/[\\/]/);

	const name = segments.at(-1) ?? '';

	return (
		!segments.some((segment) => segment.startsWith('.')) &&
		(!name.includes('.') || SOURCE_FILE.test(name))
	);
}

function watchEvents(root: string, touched: () => void, failed: (error: unknown) => void) {
	const watchers = new Map<string, FSWatcher>();

	const open = (folder: string, recursive: boolean, listener: WatchListener<string>) => {
		watchers.set(folder, watch(join(root, folder), { recursive }, listener).on('error', failed));
	};

	/** A folder that appears, or replaces another, needs a watcher of its own. */
	const follow = (folder: string) => {
		watchers.get(folder)?.close();

		if (existsSync(join(root, folder))) {
			open(folder, true, (_, file) => {
				if (!file || isSource(file)) {
					touched();
				}
			});
		}
	};

	const close = () => {
		for (const watcher of watchers.values()) {
			watcher.close();
		}
	};

	try {
		open('', false, (_, name) => {
			if (name && FOLDERS.includes(name)) {
				try {
					follow(name);
				} catch (error) {
					failed(error);
				}

				touched();
			} else if (name && ENVIRONMENT_FILES.includes(name)) {
				touched();
			}
		});
		FOLDERS.forEach(follow);
	} catch (error) {
		close();
		throw error;
	}

	return close;
}

/** The source files of one folder, which may be a link. */
async function sourceFiles(root: string, folder: string): Promise<string[]> {
	const sources = new Bun.Glob(`**/*.{${EXTENSIONS}}`);

	try {
		const files = await Array.fromAsync(sources.scan({ cwd: join(root, folder), onlyFiles: true }));

		return files.map((file) => join(folder, file));
	} catch (error) {
		if (['ENOENT', 'ENOTDIR'].includes(String(Reflect.get(Object(error), 'code')))) {
			return [];
		}

		throw error;
	}
}

async function revisions(root: string): Promise<string> {
	const files = (await Promise.all(FOLDERS.map((folder) => sourceFiles(root, folder)))).flat();

	return JSON.stringify(
		await Promise.all(
			[...ENVIRONMENT_FILES, ...files.sort()].map(async (file) => {
				// A file that is missing, also one removed since the scan, has no revision.
				const entry = await lstat(join(root, file), { bigint: true }).catch(() => undefined);

				// Not the change time: installing a package elsewhere links Bun's one copy of a
				// file once more, which changes that time in every project.
				return entry && [file, String(entry.ino), String(entry.mtimeNs), String(entry.size)];
			}),
		),
	);
}

async function watchPolled(root: string, touched: () => void, failed: (error: unknown) => void) {
	let previous = await revisions(root);

	let timer: ReturnType<typeof setTimeout> | undefined;

	let closed = false;

	const poll = async () => {
		const current = await revisions(root);

		if (current !== previous) {
			previous = current;
			touched();
		}

		schedule();
	};

	const schedule = () => {
		if (!closed) {
			timer = setTimeout(() => void poll().catch(failed), POLL_MS);
		}
	};

	schedule();

	return () => {
		closed = true;
		clearTimeout(timer);
	};
}

/**
 * Calls `changed` once after the files of `src` and `resources`, or the environment files, have
 * changed and been quiet for a moment. Resolves, once watching, to the function that ends it.
 */
async function watchApplication(
	root: string,
	changed: () => void,
	{ poll, failed }: WatchOptions,
): Promise<() => void> {
	let quiet: ReturnType<typeof setTimeout> | undefined;

	let closed = false;

	const touched = () => {
		clearTimeout(quiet);

		if (!closed) {
			quiet = setTimeout(changed, QUIET_MS);
		}
	};

	const report = (error: unknown) => failed(watchFailure(error));

	try {
		const end = await (poll ? watchPolled : watchEvents)(root, touched, report);

		return () => {
			closed = true;
			clearTimeout(quiet);
			end();
		};
	} catch (error) {
		throw watchFailure(error);
	}
}

export { ENVIRONMENT_FILES, watchApplication };
