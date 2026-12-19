import type { Stats } from 'node:fs';
import { lstat, mkdir, open, rmdir, unlink } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Extensions the application's own `bun fmt` formats; scaffold output must pass its check. */
const FORMATTED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.json', '.md', '.css']);

/**
 * Format new scaffold content with the application's formatter settings, so generated files
 * pass `bun run format:check`. Bun 1.5.0 still needs a second pass for some nested chains.
 */
function formatScaffoldContent(path: string, content: string): string {
	if (!FORMATTED_EXTENSIONS.has(extname(path))) {
		return content;
	}

	let formatted = content;

	for (let pass = 0; pass < 2; pass++) {
		const result = Bun.spawnSync(
			[process.execPath, 'fmt', '--no-script', `--stdin-filepath=${path}`],
			{ cwd: process.cwd(), stdin: Buffer.from(formatted), stdout: 'pipe', stderr: 'pipe' },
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

/** Exclusive creation; never overwrite existing files or follow existing output symlinks. */
async function createScaffoldFile(
	segments: string[],
	content: string,
	label: string,
	createdFiles: string[],
	createdDirectories: string[],
): Promise<string> {
	const target = resolve(process.cwd(), ...segments);

	const local = relative(process.cwd(), target);

	if (!local || local.startsWith(`..${sep}`) || local === '..' || isAbsolute(local)) {
		throw new Error('Scaffold output must stay inside the application directory.');
	}

	segments = local.split(sep);
	let directory = process.cwd();

	for (const segment of segments.slice(0, -1)) {
		directory = join(directory, segment);
		let entry: Stats;

		try {
			entry = await lstat(directory);
		} catch (error) {
			if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
				throw error;
			}

			const created = await mkdir(directory, { recursive: true });

			if (created === directory) {
				createdDirectories.push(directory);
			}

			entry = await lstat(directory);
		}

		if (entry.isSymbolicLink()) {
			throw new Error(`Refusing symbolic link in scaffold output: ${directory}`);
		}

		if (!entry.isDirectory()) {
			throw new Error(`Scaffold parent is not a directory: ${directory}`);
		}
	}

	const path = join(directory, segments.at(-1) ?? '');

	const formatted = formatScaffoldContent(path, content);

	const file = await open(path, 'wx').catch((error: unknown) => {
		if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
			throw new Error(`${label} already exists: ${path}; overwrite refused.`, { cause: error });
		}

		throw error;
	});

	// An exclusive open creates the file, even if a subsequent write fails partway through.
	createdFiles.push(path);

	try {
		await file.writeFile(formatted);
	} finally {
		await file.close();
	}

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

async function writeScaffoldFiles(outputs: readonly ScaffoldOutput[]): Promise<void> {
	await writeWithRollback(async (files, directories) => {
		for (const { segments, content, label } of outputs) {
			await createScaffoldFile(segments, content, label, files, directories);
		}
	});
}

async function writeWithRollback<T>(
	write: (files: string[], directories: string[]) => Promise<T>,
): Promise<T> {
	const files: string[] = [];

	const directories: string[] = [];

	try {
		return await write(files, directories);
	} catch (error) {
		const cleanupErrors: unknown[] = [];

		for (const file of files.reverse()) {
			try {
				await unlink(file);
			} catch (failure) {
				if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') {
					cleanupErrors.push(failure);
				}
			}
		}

		for (const directory of directories.reverse()) {
			try {
				await rmdir(directory);
			} catch (failure) {
				const code = (failure as NodeJS.ErrnoException).code;

				if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
					cleanupErrors.push(failure);
				}
			}
		}

		if (cleanupErrors.length > 0) {
			throw new AggregateError(
				[error, ...cleanupErrors],
				'Unable to clean up partial scaffold output.',
				{
					cause: error,
				},
			);
		}

		throw error;
	}
}

export { appRelativePath, scaffoldNameParts, writeScaffoldFile, writeScaffoldFiles };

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

	const noun =
		(
			{
				'make:factory': 'model name',
				'make:job': 'job name',
				'make:listener': 'listener name',
				'make:policy': 'policy name',
				'make:request': 'request name',
				'make:controller': 'controller name',
			} as Record<string, string>
		)[command] ?? 'name';

	if (!names[0]) {
		throw new Error(`${command} requires a ${noun}.`);
	}

	scaffoldNameParts(names[0], command);

	return [names[0], ...names.slice(1)];
}

export { scaffoldArguments };
