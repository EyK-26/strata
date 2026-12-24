/**
 * Runs the compiler for `bun strata dev` and ends it when the CLI that started this process is gone:
 * `tsc --watch` would outlive a CLI killed by SIGKILL or SIGHUP.
 */

const PARENT_POLL_MS = 250;

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;

/** Resolves with the compiler's exit code, or 128 plus the signal that asked this to end. */
async function guardCompiler(
	parent: number,
	command: readonly string[],
	parentPid: () => number = () => process.ppid,
): Promise<number> {
	let asked: number | undefined;

	let child: { kill(signal: 'SIGKILL'): void } | undefined;

	const end = (signal: number) => {
		asked ??= 128 + signal;
		child?.kill('SIGKILL');
	};

	const relays = Object.entries(SIGNALS).map(([name, number]) => {
		const relay = () => end(number);

		process.on(name, relay);

		return [name, relay] as const;
	});

	const compiler = Bun.spawn([...command], {
		stdin: 'ignore',
		stdout: 'inherit',
		stderr: 'inherit',
	});

	child = compiler;

	const watch = setInterval(() => {
		if (parentPid() !== parent) {
			end(SIGNALS.SIGHUP);
		}
	}, PARENT_POLL_MS);

	try {
		const code = await compiler.exited;

		return asked ?? code;
	} finally {
		clearInterval(watch);
		for (const [name, relay] of relays) {
			process.off(name, relay);
		}
	}
}

if (import.meta.main) {
	const [parent, ...command] = process.argv.slice(2);

	process.exit(await guardCompiler(Number(parent), command));
}

export { guardCompiler };
