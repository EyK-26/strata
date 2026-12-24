import { constants, lstatSync, readSync, rmdirSync, type Stats, unlinkSync } from 'node:fs';
import { type FileHandle, lstat, mkdir, open } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Extensions the application's own `bun fmt` formats; scaffold output must pass its check. */
const FORMATTED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.json', '.md', '.css']);

/**
 * Format new scaffold content with the application's formatter settings, so generated files
 * pass `bun run format:check`. Bun 1.5.0 still needs a second pass for some nested chains.
 */
/** `root` is the application whose formatter settings apply. */
function formatScaffoldContent(path: string, content: string, root = process.cwd()): string {
	if (!FORMATTED_EXTENSIONS.has(extname(path))) {
		return content;
	}

	let formatted = content;

	for (let pass = 0; pass < 2; pass++) {
		const result = Bun.spawnSync(
			[process.execPath, 'fmt', '--no-script', `--stdin-filepath=${path}`],
			{ cwd: root, stdin: Buffer.from(formatted), stdout: 'pipe', stderr: 'pipe' },
		);

		if (!result.success) {
			throw new Error(
				`Could not format scaffold output ${appRelativePath(path)}: ${result.stderr.toString().trim()}`,
			);
		}

		formatted = result.stdout.toString();
	}

	return formatted;
}

/** Report scaffold output relative to the application root, with forward slashes. */
function appRelativePath(path: string): string {
	return relative(process.cwd(), path).split(sep).join('/');
}

/** Validate before normalization so traversal and punctuation cannot become a different name. */
function scaffoldNameParts(
	value: string | undefined,
	command: string,
	options: { filename?: boolean } = {},
): string[] {
	if (!value) {
		throw new Error(`${command} requires a name.`);
	}

	const parts = value.split('/');

	const pattern = options.filename ? /^_?[A-Za-z0-9][A-Za-z0-9 _-]*$/ : /^[A-Za-z][A-Za-z0-9 _-]*$/;

	if (parts.some((part) => !pattern.test(part) || part !== part.trim())) {
		throw new Error(
			`${command} requires a valid relative name; use letters, digits, spaces, _ or - within slash-separated names.`,
		);
	}

	return parts;
}

interface ScaffoldDirectory {
	path: string;
	identity: Stats;
	parents?: ScaffoldDirectory[];
}

interface ScaffoldFile {
	path: string;
	file: FileHandle;
	content: Buffer;
	parents: ScaffoldDirectory[];
	written?: Stats;
	bytesWritten: number;
}

function errorCode(error: unknown): unknown {
	return error instanceof Error && 'code' in error ? error.code : undefined;
}

function sameIdentity(left: Stats, right: Stats): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function sameFileState(current: Stats, recorded: Stats): boolean {
	return (
		current.isFile() &&
		sameIdentity(current, recorded) &&
		current.mode === recorded.mode &&
		current.size === recorded.size &&
		current.mtimeMs === recorded.mtimeMs &&
		current.ctimeMs === recorded.ctimeMs
	);
}

/** Exclusive creation; never overwrite existing files or follow existing output symlinks. */
async function createScaffoldFile(
	segments: string[],
	content: string,
	label: string,
	createdFiles: ScaffoldFile[],
	createdDirectories: ScaffoldDirectory[],
): Promise<string> {
	const target = resolve(process.cwd(), ...segments);

	const local = relative(process.cwd(), target);

	if (!local || local.startsWith(`..${sep}`) || local === '..' || isAbsolute(local)) {
		throw new Error('Scaffold output must stay inside the application directory.');
	}

	segments = local.split(sep);
	let directory = process.cwd();

	const parents: ScaffoldDirectory[] = [{ path: directory, identity: await lstat(directory) }];

	for (const segment of segments.slice(0, -1)) {
		directory = join(directory, segment);
		let entry: Stats;

		try {
			entry = await lstat(directory);
		} catch (error) {
			if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
				throw error;
			}

			try {
				await mkdir(directory);
				entry = await lstat(directory);
				createdDirectories.push({ path: directory, identity: entry, parents: [...parents] });
			} catch (failure) {
				if (errorCode(failure) !== 'EEXIST') {
					throw failure;
				}

				entry = await lstat(directory);
			}
		}

		if (entry.isSymbolicLink()) {
			throw new Error(`Refusing symbolic link in scaffold output: ${directory}`);
		}

		if (!entry.isDirectory()) {
			throw new Error(`Scaffold parent is not a directory: ${directory}`);
		}

		parents.push({ path: directory, identity: entry });
	}

	const path = join(directory, segments.at(-1) ?? '');

	const formatted = formatScaffoldContent(path, content);

	checkParents(parents);

	const file = await open(
		path,
		constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
	).catch((error: unknown) => {
		if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
			throw new Error(`${label} already exists: ${path}; overwrite refused.`, { cause: error });
		}

		throw error;
	});

	// Keep the handle until the transaction ends: a removed inode cannot be reused by a
	// replacement, and failed writes can still be checked through the original handle.
	const created: ScaffoldFile = {
		path,
		file,
		content: Buffer.from(formatted),
		parents,
		bytesWritten: 0,
	};

	createdFiles.push(created);

	try {
		while (created.bytesWritten < created.content.length) {
			const { bytesWritten } = await file.write(
				created.content,
				created.bytesWritten,
				created.content.length - created.bytesWritten,
				created.bytesWritten,
			);

			if (bytesWritten === 0) {
				throw new Error(`Scaffold write made no progress: ${path}`);
			}

			created.bytesWritten += bytesWritten;
		}
	} catch (error) {
		// A failed write can leave a prefix behind. Never adopt arbitrary bytes as our own.
		// If stat fails, rollback must preserve the file and report uncertain ownership.
		try {
			created.written = await file.stat();
		} catch {
			// Preserve the original write failure.
		}

		throw error;
	}

	created.written = await file.stat();

	return path;
}

interface ScaffoldOutput {
	segments: string[];
	content: string;
	label: string;
}

async function writeScaffoldFile(
	segments: string[],
	content: string,
	label: string,
): Promise<string> {
	return writeWithRollback((files, directories) =>
		createScaffoldFile(segments, content, label, files, directories),
	);
}

async function writeScaffoldFiles(
	outputs: readonly ScaffoldOutput[],
	validate?: () => void,
): Promise<void> {
	validate?.();
	await writeWithRollback(async (files, directories) => {
		for (const { segments, content, label } of outputs) {
			await createScaffoldFile(segments, content, label, files, directories);
		}

		// Another maker can choose a different timestamp while we write the companion files.
		// Recheck before committing so a conflict rolls back only this invocation's files.
		validate?.();
	});
}

/** Check every parent before touching a pathname; lstat never follows a final symlink. */
function checkParents(parents: ScaffoldDirectory[]): void {
	for (const { path, identity } of parents) {
		const current = lstatSync(path);

		if (!current.isDirectory() || !sameIdentity(current, identity)) {
			throw new Error(`Concurrent change in scaffold directory: ${path}`);
		}
	}
}

function rollbackFile({ path, file, content, parents, written, bytesWritten }: ScaffoldFile): void {
	checkParents(parents);
	const current = lstatSync(path);

	if (!written || !sameFileState(current, written) || current.size !== bytesWritten) {
		throw new Error(`Concurrent change or uncertain ownership during scaffold rollback: ${path}`);
	}

	const expected = content.subarray(0, current.size);

	const actual = Buffer.alloc(expected.length);

	let offset = 0;

	while (offset < actual.length) {
		const count = readSync(file.fd, actual, offset, actual.length - offset, offset);

		if (count === 0) {
			break;
		}

		offset += count;
	}

	if (offset !== actual.length || !actual.equals(expected)) {
		throw new Error(`Concurrent change during scaffold rollback: ${path}`);
	}

	// Recheck after reading, then remove without yielding to other in-process writers.
	checkParents(parents);

	if (!sameFileState(lstatSync(path), written)) {
		throw new Error(`Concurrent change during scaffold rollback: ${path}`);
	}

	unlinkSync(path);
}

async function writeWithRollback<T>(
	write: (files: ScaffoldFile[], directories: ScaffoldDirectory[]) => Promise<T>,
): Promise<T> {
	const files: ScaffoldFile[] = [];

	const directories: ScaffoldDirectory[] = [];

	let result!: T;

	let failed = false;

	let failure: unknown;

	try {
		result = await write(files, directories);
	} catch (error) {
		failed = true;
		failure = error;
		const cleanupErrors: unknown[] = [];

		for (const file of files.toReversed()) {
			try {
				rollbackFile(file);
			} catch (failure) {
				if (errorCode(failure) !== 'ENOENT') {
					cleanupErrors.push(failure);
				}
			}
		}

		for (const { path, identity, parents } of directories.toReversed()) {
			try {
				// Check ancestors as well, so a replaced parent cannot redirect cleanup.
				checkParents(parents ?? []);

				const current = lstatSync(path);

				if (!current.isDirectory() || !sameIdentity(current, identity)) {
					throw new Error(`Concurrent change in scaffold directory: ${path}`);
				}

				rmdirSync(path);
			} catch (failure) {
				const code = errorCode(failure);

				if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
					cleanupErrors.push(failure);
				}
			}
		}

		if (cleanupErrors.length > 0) {
			failure = new AggregateError(
				[error, ...cleanupErrors],
				'Unable to clean up partial scaffold output; changed files were preserved.',
				{ cause: error },
			);
		}
	}

	const closeErrors: unknown[] = [];

	for (const { file } of files) {
		try {
			await file.close();
		} catch (error) {
			closeErrors.push(error);
		}
	}

	if (closeErrors.length > 0) {
		throw new AggregateError(
			failed ? [failure, ...closeErrors] : closeErrors,
			'Unable to close scaffold output.',
			{ cause: failure },
		);
	}

	if (failed) {
		throw failure;
	}

	return result;
}

export {
	appRelativePath,
	scaffoldNameParts,
	writeScaffoldFile,
	writeScaffoldFiles,
	formatScaffoldContent,
};

function scaffoldArguments(
	command: string,
	args: string[],
	flags: string[] = [],
): [string, ...string[]] | undefined {
	if (args.includes('--help') || args.includes('-h')) {
		console.log(
			`Usage: bun strata ${command} <Name>${command === 'make:listener' ? ' <event>' : ''}${flags.map((flag) => ` [${flag}]`).join('')}`,
		);

		return;
	}

	const names = args.filter((arg) => !flags.includes(arg));

	if (names.some((arg) => arg.startsWith('-'))) {
		throw new Error(`Unsupported ${command} option; use --help.`);
	}

	if (names.length > (command === 'make:listener' ? 2 : 1)) {
		throw new Error(`${command} received too many arguments; use --help.`);
	}

	const namesByCommand: Readonly<Record<string, string>> = {
		'make:factory': 'model name',
		'make:job': 'job name',
		'make:listener': 'listener name',
		'make:policy': 'policy name',
		'make:request': 'request name',
		'make:controller': 'controller name',
	};

	const noun = namesByCommand[command] ?? 'name';

	if (!names[0]) {
		throw new Error(`${command} requires a ${noun}.`);
	}

	scaffoldNameParts(names[0], command);

	return [names[0], ...names.slice(1)];
}

export { scaffoldArguments };
