import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { bunExecutable } from './bunChildResource.ts';
import { escapeTerminal } from './scaffold/literals.ts';

/** Bun runs TypeScript without checking it, so `bun strata dev` runs the compiler beside it. */

const MAX_DIAGNOSTICS = 20;

const GUARD = Bun.resolveSync('#cli/typecheckGuard', import.meta.dir);

/** SIGHUP, SIGINT and SIGTERM: someone ended the check, so there is nothing to report. */
const INTERRUPTED = new Set([129, 130, 143]);

interface Typecheck {
	/** Ends the compiler and waits for it; safe to call once it has exited. */
	stop(): Promise<void>;
}

/** The compiler of the application's own `typescript`, found as Node resolves packages. */
function compilerPath(root: string): string | undefined {
	for (let directory = root; ; directory = dirname(directory)) {
		const path = join(directory, 'node_modules/typescript/bin/tsc');

		if (existsSync(path)) {
			return path;
		}

		if (dirname(directory) === directory) {
			return undefined;
		}
	}
}

/**
 * Turns the lines of `tsc --watch --pretty false` into one `file:line: message` per diagnostic,
 * printed when its pass ends. Status lines and the indented detail of a diagnostic are dropped.
 */
function diagnosticReporter(print: (line: string) => void): (line: string) => void {
	let found: string[] = [];

	return (line) => {
		if (/ - Found \d+ errors?\. Watching for file changes\./.test(line)) {
			for (const diagnostic of found.slice(0, MAX_DIAGNOSTICS)) {
				print(diagnostic);
			}

			if (found.length > MAX_DIAGNOSTICS) {
				print(`${found.length - MAX_DIAGNOSTICS} more type errors`);
			}

			if (!found.length) {
				print('no type errors');
			}

			found = [];

			return;
		}

		const located = /^(.+?)\((\d+),\d+\): error TS\d+: (.*)$/.exec(line);

		const message = located
			? `${located[1]}:${located[2]}: ${located[3]}`
			: /^error TS\d+: (.*)$/.exec(line)?.[1];

		if (message !== undefined) {
			found.push(escapeTerminal(message));
		}
	};
}

async function readLines(
	reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
	accept: (line: string) => void,
): Promise<void> {
	const decoder = new TextDecoder();

	let rest = '';

	for (let next = await reader.read(); !next.done; next = await reader.read()) {
		const chunk = next.value;

		const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);

		rest = lines.pop() ?? '';
		lines.forEach(accept);
	}
}

/**
 * Check the application's types on every change, without emitting. Undefined when it has no
 * `tsconfig.json` or no `typescript` installed. A failing check never touches the server.
 */
function startTypecheck(
	root: string,
	print: (line: string) => void = console.log,
): Typecheck | undefined {
	const compiler = compilerPath(root);

	if (!compiler || !existsSync(join(root, 'tsconfig.json'))) {
		return undefined;
	}

	const child = Bun.spawn(
		[
			bunExecutable(),
			GUARD,
			String(process.pid),
			bunExecutable(),
			compiler,
			'--noEmit',
			'--watch',
			'--preserveWatchOutput',
			'--pretty',
			'false',
		],
		{ cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' },
	);

	let stopping = false;

	// The guard ends the compiler before it exits itself.
	const kill = () => child.kill('SIGTERM');

	// A forced exit of the CLI must not wait for the guard to notice it.
	process.on('exit', kill);

	const output = child.stdout.getReader();

	const reported = readLines(output, diagnosticReporter(print));

	const ended = child.exited.then((code) => {
		process.off('exit', kill);

		if (!stopping && !INTERRUPTED.has(code)) {
			print(`Type checking stopped: tsc exited with code ${code}.`);
		}
	});

	return {
		async stop() {
			stopping = true;
			kill();
			await ended;
			// A compiler orphaned by a killed guard holds the output open, so do not wait for its end.
			await output.cancel();
			await reported;
		},
	};
}

export type { Typecheck };
export { diagnosticReporter, startTypecheck };
