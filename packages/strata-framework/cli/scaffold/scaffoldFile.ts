import { lstat, mkdir, open, rmdir, unlink } from 'node:fs/promises';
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

interface ScaffoldOutput {
	segments: string[];
	content: string;
	label: string;
}

/** What one command created so far: all of it goes again if the command fails. */
interface Created {
	readonly files: string[];
	readonly directories: string[];
}

function errorCode(error: unknown): unknown {
	return error instanceof Error && 'code' in error ? error.code : undefined;
}

/** The directory of an output, made as needed. No part of it may be a symbolic link. */
async function scaffoldDirectory(segments: readonly string[], created: Created): Promise<string> {
	let directory = process.cwd();

	for (const segment of segments) {
		directory = join(directory, segment);

		try {
			await mkdir(directory);
			created.directories.push(directory);
		} catch (error) {
			if (errorCode(error) !== 'EEXIST') {
				throw error;
			}
		}

		const entry = await lstat(directory);

		if (entry.isSymbolicLink()) {
			throw new Error(`Refusing symbolic link in scaffold output: ${directory}`);
		}

		if (!entry.isDirectory()) {
			throw new Error(`Scaffold parent is not a directory: ${directory}`);
		}
	}

	return directory;
}

/** Exclusive creation; never overwrite existing files or follow existing output symlinks. */
async function createScaffoldFile(
	{ segments, content, label }: ScaffoldOutput,
	created: Created,
): Promise<string> {
	const local = relative(process.cwd(), resolve(process.cwd(), ...segments));

	if (!local || local.startsWith(`..${sep}`) || local === '..' || isAbsolute(local)) {
		throw new Error('Scaffold output must stay inside the application directory.');
	}

	const parts = local.split(sep);

	const path = join(await scaffoldDirectory(parts.slice(0, -1), created), parts.at(-1) ?? '');

	const formatted = formatScaffoldContent(path, content);

	const file = await open(path, 'wx').catch((error: unknown) => {
		if (errorCode(error) === 'EEXIST') {
			throw new Error(`${label} already exists: ${path}; overwrite refused.`, { cause: error });
		}

		throw error;
	});

	created.files.push(path);

	try {
		await file.writeFile(formatted);
	} finally {
		await file.close();
	}

	return path;
}

/** Remove what a failed command created. A directory with anything else in it stays. */
async function removeCreated({ files, directories }: Created, failure: unknown): Promise<void> {
	const errors: unknown[] = [];

	const remove = async (removal: () => Promise<void>, expected: readonly string[]) => {
		try {
			await removal();
		} catch (error) {
			if (!expected.includes(String(errorCode(error)))) {
				errors.push(error);
			}
		}
	};

	for (const path of files.toReversed()) {
		await remove(() => unlink(path), ['ENOENT']);
	}

	for (const path of directories.toReversed()) {
		await remove(() => rmdir(path), ['ENOENT', 'ENOTEMPTY', 'EEXIST']);
	}

	if (errors.length > 0) {
		throw new AggregateError([failure, ...errors], 'Unable to clean up partial scaffold output.', {
			cause: failure,
		});
	}
}

async function writeScaffoldFiles(
	outputs: readonly ScaffoldOutput[],
	validate?: () => void,
): Promise<string[]> {
	validate?.();

	const created: Created = { files: [], directories: [] };

	try {
		const paths: string[] = [];

		for (const output of outputs) {
			paths.push(await createScaffoldFile(output, created));
		}

		// Another maker can choose a different timestamp while we write the companion files.
		// Recheck before committing so a conflict rolls back only this invocation's files.
		validate?.();

		return paths;
	} catch (error) {
		await removeCreated(created, error);
		throw error;
	}
}

async function writeScaffoldFile(
	segments: string[],
	content: string,
	label: string,
): Promise<string> {
	const [path = ''] = await writeScaffoldFiles([{ segments, content, label }]);

	return path;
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
): [string, ...string[]] {
	const names = args.filter((arg) => !flags.includes(arg));

	if (names.some((arg) => arg.startsWith('-'))) {
		throw new Error(`Unsupported ${command} option.`);
	}

	if (names.length > (command === 'make:listener' ? 2 : 1)) {
		throw new Error(`${command} received too many arguments.`);
	}

	const namesByCommand: Readonly<Record<string, string>> = {
		'make:factory': 'model name',
		'make:job': 'job name',
		'make:language': 'language tag',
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
