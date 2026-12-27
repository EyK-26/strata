/**
 * Git environment for commands that name their repository by working directory.
 *
 * Git exports variables such as `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` to its hooks, and
 * every command started from a hook inherits them. They take precedence over the working
 * directory, so a `git` command meant for a temporary repository (or for the `cwd` a script was
 * given) acts on the repository that ran the hook instead: commits, checkouts and branch moves
 * land in the developer's checkout.
 *
 * These are the variables `git rev-parse --local-env-vars` lists: the ones that locate a
 * repository or alter how it is read. Removing them makes Git discover the repository from the
 * working directory again. `tests/tooling/gitEnvironment.test.ts` checks the list against the
 * installed Git.
 */
export const GIT_LOCATION_VARIABLES: readonly string[] = [
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_COMMON_DIR',
	'GIT_CONFIG',
	'GIT_CONFIG_COUNT',
	'GIT_CONFIG_PARAMETERS',
	'GIT_DIR',
	'GIT_GRAFT_FILE',
	'GIT_IMPLICIT_WORK_TREE',
	'GIT_INDEX_FILE',
	'GIT_NO_REPLACE_OBJECTS',
	'GIT_OBJECT_DIRECTORY',
	'GIT_PREFIX',
	'GIT_REPLACE_REF_BASE',
	'GIT_SHALLOW_FILE',
	'GIT_WORK_TREE',
];

const LOCATION = new Set(GIT_LOCATION_VARIABLES);

/** A copy of `environment` in which Git finds the repository from the working directory. */
export function gitEnvironment(
	environment: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
	return Object.fromEntries(Object.entries(environment).filter(([name]) => !LOCATION.has(name)));
}
