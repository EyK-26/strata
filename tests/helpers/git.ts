import { gitEnvironment } from '../../scripts/git-environment.ts';

/**
 * Run `git` in `cwd` and return its trimmed output, throwing on failure.
 *
 * The repository is always the one `cwd` belongs to: Git variables inherited from a hook (the
 * pre-push hook runs the unit suite) would otherwise point every command at the checkout that
 * ran the hook.
 */
export function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(['git', ...args], {
		cwd,
		env: gitEnvironment(process.env),
		stdout: 'pipe',
		stderr: 'pipe',
	});

	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`);
	}

	return result.stdout.toString().trim();
}
