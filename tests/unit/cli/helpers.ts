import { spyOn } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import * as commandDefinitions from '#cli/commandDefinitions';
import type { RunCommand } from '#cli/types';

import { candidatePackage, useStrataPackage } from '../../../scripts/candidate-packages';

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

function installGeneratedAppDependencies(app: string): void {
	const result = Bun.spawnSync({
		cmd: ['bun', 'install', '--prefer-offline'],
		cwd: app,
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
		killSignal: 'SIGKILL',
	});

	if (result.exitCode !== 0) {
		throw new Error(
			`Generated-app installation failed (${result.exitCode ?? result.signalCode ?? 'timeout'}) in ${app}:\n${new TextDecoder().decode(result.stdout)}\n${new TextDecoder().decode(result.stderr)}`,
		);
	}
}

/** Install this checkout's framework, whose internal paths the repository's fixtures import. */
async function useRepositoryPackages(
	manifest: { dependencies: Record<string, string>; imports?: Record<string, string> },
	app: string,
	archives = join(app, '.packages'),
): Promise<void> {
	mkdirSync(archives, { recursive: true });
	useStrataPackage(manifest, await candidatePackage('sources', archives), 'sources');
}

export {
	captureConsole,
	installGeneratedAppDependencies,
	replaceHandlers,
	repoRoot,
	useRepositoryPackages,
};
