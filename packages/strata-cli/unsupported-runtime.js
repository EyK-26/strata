// Every @getstrata/cli entry resolves here outside Bun: the CLI ships TypeScript that only Bun runs.
throw new Error(
	'@getstrata/cli requires Bun >= 1.4.5. It does not run on Node.js or other runtimes; run it with bun.',
);
