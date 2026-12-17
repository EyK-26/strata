async function runInteractiveShell(
	command: string[],
	options: { cwd?: string; cols?: number; rows?: number } = {},
): Promise<number> {
	// try/finally rather than `await using`: the published entry must parse on every runtime so
	// a foreign runtime reaches the package's "requires Bun" error instead of a syntax error.
	const terminal = new Bun.Terminal({
		cols: options.cols ?? 120,
		rows: options.rows ?? 30,
	});

	try {
		const proc = Bun.spawn(command, {
			terminal,
			cwd: options.cwd,
			stdin: 'inherit',
		});

		await proc.exited;

		return proc.exitCode ?? 1;
	} finally {
		await terminal[Symbol.asyncDispose]();
	}
}

export { runInteractiveShell };
