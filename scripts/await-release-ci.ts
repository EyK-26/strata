#!/usr/bin/env bun

/**
 * Release admission: publish only a commit that main-branch CI already proved.
 *
 * The release workflow runs this before publication instead of repeating CI's suite. It
 * waits for every required workflow from a push to `main` at the exact tagged commit, so a
 * tag pushed while CI is still running simply waits. A failed run, an unknown commit (after
 * the timeout) or a GitHub API error that is not transient fails closed.
 */

const REQUIRED_WORKFLOWS = ['ci.yml', 'security.yml'] as const;

interface WorkflowRun {
	readonly head_sha: string;
	readonly head_branch: string | null;
	readonly event: string;
	readonly status: string | null;
	readonly conclusion: string | null;
	readonly html_url?: string;
}

type WorkflowState =
	| { readonly state: 'passed' }
	| { readonly state: 'pending'; readonly reason: string }
	| { readonly state: 'failed'; readonly url?: string };

type Admission =
	| { readonly state: 'passed' }
	| { readonly state: 'pending'; readonly waitingFor: readonly string[] }
	| { readonly state: 'failed'; readonly failures: readonly string[] };

/** Only a main-branch push run at the exact commit counts; PR runs and other commits never do. */
function workflowState(runs: readonly WorkflowRun[], commit: string): WorkflowState {
	const eligible = runs.filter(
		(run) => run.head_sha === commit && run.head_branch === 'main' && run.event === 'push',
	);

	if (eligible.some((run) => run.status === 'completed' && run.conclusion === 'success')) {
		return { state: 'passed' };
	}

	if (eligible.some((run) => run.status !== 'completed')) {
		return { state: 'pending', reason: 'running' };
	}

	const failed = eligible[0];

	if (failed) {
		return { state: 'failed', url: failed.html_url };
	}

	return { state: 'pending', reason: 'not started' };
}

function admission(
	runsByWorkflow: ReadonlyMap<string, readonly WorkflowRun[]>,
	commit: string,
): Admission {
	const failures: string[] = [];

	const waitingFor: string[] = [];

	for (const [workflow, runs] of runsByWorkflow) {
		const result = workflowState(runs, commit);

		if (result.state === 'failed') {
			failures.push(result.url ? `${workflow} (${result.url})` : workflow);
		} else if (result.state === 'pending') {
			waitingFor.push(`${workflow} (${result.reason})`);
		}
	}

	if (failures.length > 0) {
		return { state: 'failed', failures };
	}

	return waitingFor.length > 0 ? { state: 'pending', waitingFor } : { state: 'passed' };
}

/** A registry or network hiccup is retried; anything else (auth, missing workflow) is not. */
class TransientApiError extends Error {}

interface AwaitOptions {
	readonly commit: string;
	readonly workflows?: readonly string[];
	readonly fetchRuns: (workflow: string, commit: string) => Promise<readonly WorkflowRun[]>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
	readonly log: (message: string) => void;
	readonly timeoutMs: number;
	readonly intervalMs: number;
}

async function readAdmission(
	commit: string,
	workflows: readonly string[],
	fetchRuns: AwaitOptions['fetchRuns'],
): Promise<Admission> {
	const runs = new Map<string, readonly WorkflowRun[]>();

	for (const workflow of workflows) {
		runs.set(workflow, await fetchRuns(workflow, commit));
	}

	return admission(runs, commit);
}

async function awaitReleaseCi(options: AwaitOptions): Promise<void> {
	const workflows = options.workflows ?? REQUIRED_WORKFLOWS;

	const deadline = options.now() + options.timeoutMs;

	for (;;) {
		let waitingFor: readonly string[];

		try {
			const result = await readAdmission(options.commit, workflows, options.fetchRuns);

			if (result.state === 'passed') {
				options.log(`Main CI passed for ${options.commit}: ${workflows.join(', ')}.`);

				return;
			}

			if (result.state === 'failed') {
				throw new Error(
					`Main CI failed for ${options.commit}: ${result.failures.join(', ')}. ` +
						'Nothing was published. Fix or re-run the failed workflow on main, then re-run ' +
						'this release; a fix that changes source needs a new version and tag.',
				);
			}

			waitingFor = result.waitingFor;
		} catch (error) {
			if (!(error instanceof TransientApiError)) {
				throw error;
			}

			waitingFor = [`GitHub API (${error.message})`];
		}

		if (options.now() >= deadline) {
			throw new Error(
				`Timed out waiting for main CI at ${options.commit}: ${waitingFor.join(', ')}. ` +
					'Nothing was published. Check that the tag points at a commit pushed to main, ' +
					'then re-run this release once its CI has passed.',
			);
		}

		options.log(`Waiting for main CI at ${options.commit}: ${waitingFor.join(', ')}.`);
		await options.sleep(options.intervalMs);
	}
}

/** Read-only preflight for the maintainer. Never dispatch or wait for a missing workflow. */
export async function checkTagAdmission(options: {
	commit: string;
	main: string;
	clean: boolean;
	fetchRuns: AwaitOptions['fetchRuns'];
}): Promise<void> {
	const { commit, main, clean, fetchRuns } = options;

	if (!clean || !/^[0-9a-f]{40}$/.test(commit) || commit !== main) {
		throw new Error('Use a clean checkout at the current origin/main commit.');
	}

	const result = await readAdmission(commit, REQUIRED_WORKFLOWS, fetchRuns);

	if (result.state !== 'passed') {
		const reasons = result.state === 'pending' ? result.waitingFor : result.failures;

		throw new Error(
			`Do not tag ${commit}. Required main push checks have not passed: ${reasons.join(', ')}. A skipped push needs a new, unskipped main commit.`,
		);
	}
}

function githubRunsFetcher(
	repository: string,
	token: string,
	request: typeof fetch = fetch,
): AwaitOptions['fetchRuns'] {
	return async (workflow, commit) => {
		const query = new URLSearchParams({
			head_sha: commit,
			event: 'push',
			branch: 'main',
			per_page: '100',
		});

		let response: Response;

		try {
			response = await request(
				`https://api.github.com/repos/${repository}/actions/workflows/${workflow}/runs?${query}`,
				{
					headers: {
						accept: 'application/vnd.github+json',
						authorization: `Bearer ${token}`,
						'x-github-api-version': '2022-11-28',
					},
				},
			);
		} catch (error) {
			throw new TransientApiError(error instanceof Error ? error.message : String(error));
		}

		if (response.status >= 500 || response.status === 429) {
			throw new TransientApiError(`HTTP ${response.status} for ${workflow}`);
		}

		if (!response.ok) {
			throw new Error(`Cannot read ${workflow} runs: HTTP ${response.status}.`);
		}

		const body = (await response.json()) as { workflow_runs?: unknown };

		if (!Array.isArray(body.workflow_runs)) {
			throw new Error(`Unexpected ${workflow} runs response.`);
		}

		return body.workflow_runs as WorkflowRun[];
	};
}

if (import.meta.main) {
	const commit = Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trim();

	const repository = process.env.GITHUB_REPOSITORY;

	const token = process.env.GITHUB_TOKEN;

	if (!repository || !token || !/^[0-9a-f]{40}$/.test(commit)) {
		console.error('Missing release identity: GITHUB_REPOSITORY, GITHUB_TOKEN and a git commit.');
		process.exit(1);
	}

	try {
		await awaitReleaseCi({
			commit,
			fetchRuns: githubRunsFetcher(repository, token),
			sleep: (ms) => Bun.sleep(ms),
			now: () => Date.now(),
			log: (message) => console.log(message),
			timeoutMs: Number(process.env.RELEASE_CI_TIMEOUT_MS ?? 60 * 60_000),
			intervalMs: 30_000,
		});
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}

export {
	admission,
	awaitReleaseCi,
	githubRunsFetcher,
	REQUIRED_WORKFLOWS,
	TransientApiError,
	type WorkflowRun,
	workflowState,
};
