import { spyOn } from 'bun:test';
import { join } from 'node:path';

import * as commandDefinitions from '#cli/commandDefinitions';
import type { RunCommand } from '#cli/types';

const repoRoot = join(import.meta.dir, '../../..');

function captureConsole(): {
	logs: string[];
	errors: string[];
	restore: () => void;
} {
	const logs: string[] = [];

	const errors: string[] = [];

	const originalLog = console.log;

	const originalError = console.error;

	console.log = (...args: unknown[]) => {
		logs.push(args.map(String).join(' '));
	};
	console.error = (...args: unknown[]) => {
		errors.push(args.map(String).join(' '));
	};

	return {
		logs,
		errors,
		restore: () => {
			console.log = originalLog;
			console.error = originalError;
		},
	};
}

/** Puts `handlers` in place of what the named commands run, so that nothing boots or generates. */
function replaceHandlers(handlers: Readonly<Record<string, RunCommand>>) {
	const { commandRegistry } = commandDefinitions;

	const replaced = Object.entries(handlers).map(([name, handler]) => [
		name,
		{ ...commandDefinitions.commandDefinition(name), name, load: async () => handler },
	]);

	// Offered whether or not the root has the application a command needs.
	return spyOn(commandDefinitions, 'commandRegistry').mockImplementation((...args) => ({
		...commandRegistry(...args),
		...Object.fromEntries(replaced),
	}));
}

export { captureConsole, replaceHandlers, repoRoot };
