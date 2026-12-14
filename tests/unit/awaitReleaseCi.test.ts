import { describe, expect, test } from 'bun:test';

import {
	admission,
	awaitReleaseCi,
	checkTagAdmission,
	githubRunsFetcher,
	REQUIRED_WORKFLOWS,
	TransientApiError,
	type WorkflowRun,
	workflowState,
} from '../../scripts/await-release-ci.ts';

const commit = 'a'.repeat(40);

const run = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
	head_sha: commit,
	head_branch: 'main',
	event: 'push',
	status: 'completed',
	conclusion: 'success',
	html_url: 'https://github.example/runs/1',
	...overrides,
});

describe('workflowState', () => {
	test('a successful main push run at the exact commit passes', () => {
		expect(workflowState([run()], commit)).toEqual({ state: 'passed' });
	});

	test('PR runs, other branches and other commits never count', () => {
		for (const ineligible of [
			run({ event: 'pull_request' }),
			run({ head_branch: 'feature' }),
			run({ head_sha: 'b'.repeat(40) }),
		]) {
			expect(workflowState([ineligible], commit)).toEqual({
				state: 'pending',
				reason: 'not started',
			});
		}
	});

	test('a queued or running run is pending', () => {
		expect(workflowState([run({ status: 'in_progress', conclusion: null })], commit)).toEqual({
			state: 'pending',
			reason: 'running',
		});
	});

	test('a completed run without success fails, unless a re-run succeeded', () => {
		const failed = run({ conclusion: 'failure', html_url: 'https://github.example/runs/2' });

		expect(workflowState([failed], commit)).toEqual({
			state: 'failed',
			url: 'https://github.example/runs/2',
		});
		expect(workflowState([run({ conclusion: 'cancelled' })], commit).state).toBe('failed');
		expect(workflowState([failed, run()], commit)).toEqual({ state: 'passed' });
	});

	test('a running re-run after a failure is still pending, not failed', () => {
		expect(
			workflowState(
				[run({ conclusion: 'failure' }), run({ status: 'queued', conclusion: null })],
				commit,
			).state,
		).toBe('pending');
	});
});

describe('admission', () => {
	test('passes only when every required workflow passed', () => {
		expect(
			admission(
				new Map([
					['ci.yml', [run()]],
					['security.yml', [run()]],
				]),
				commit,
			),
		).toEqual({ state: 'passed' });
		expect(
			admission(
				new Map([
					['ci.yml', [run()]],
					['security.yml', []],
				]),
				commit,
			),
		).toEqual({
			state: 'pending',
			waitingFor: ['security.yml (not started)'],
		});
	});

	test('any failure wins over pending workflows', () => {
		expect(
			admission(
				new Map([
					['ci.yml', [run({ conclusion: 'failure', html_url: undefined })]],
					['security.yml', [run({ status: 'in_progress', conclusion: null })]],
				]),
				commit,
			),
		).toEqual({ state: 'failed', failures: ['ci.yml'] });
	});

	test('requires both CI and Security', () => {
		expect(REQUIRED_WORKFLOWS).toEqual(['ci.yml', 'security.yml']);
	});
});

function clock() {
	let current = 0;

	return {
		now: () => current,
		sleep: async (ms: number) => {
			current += ms;
		},
	};
}

const base = (fetchRuns: Parameters<typeof awaitReleaseCi>[0]['fetchRuns']) => ({
	commit,
	fetchRuns,
	...clock(),
	log: () => {},
	timeoutMs: 120_000,
	intervalMs: 30_000,
});

describe('awaitReleaseCi', () => {
	test('waits while CI runs and returns once it passes', async () => {
		const states: WorkflowRun[][] = [
			[],
			[run({ status: 'in_progress', conclusion: null })],
			[run()],
		];

		let polls = 0;

		const logs: string[] = [];

		await awaitReleaseCi({
			...base(async () => states[Math.min(polls, states.length - 1)] ?? []),
			workflows: ['ci.yml'],
			sleep: async () => {
				polls += 1;
			},
			log: (message) => logs.push(message),
		});

		expect(polls).toBe(2);
		expect(logs.at(-1)).toContain('Main CI passed');
	});

	test('fails immediately when a required workflow failed', async () => {
		let sleeps = 0;

		await expect(
			awaitReleaseCi({
				...base(async () => [run({ conclusion: 'failure' })]),
				sleep: async () => {
					sleeps += 1;
				},
			}),
		).rejects.toThrow(/Main CI failed .*Nothing was published/);
		expect(sleeps).toBe(0);
	});

	test('times out when CI never runs for the commit', async () => {
		await expect(awaitReleaseCi(base(async () => []))).rejects.toThrow(
			/Timed out waiting for main CI .*ci\.yml \(not started\)/,
		);
	});

	test('retries transient API errors but not other errors', async () => {
		let calls = 0;

		await awaitReleaseCi(
			base(async () => {
				calls += 1;

				if (calls === 1) {
					throw new TransientApiError('HTTP 502');
				}

				return [run()];
			}),
		);
		expect(calls).toBe(3);

		await expect(
			awaitReleaseCi(
				base(async () => {
					throw new Error('Cannot read ci.yml runs: HTTP 404.');
				}),
			),
		).rejects.toThrow('HTTP 404');
	});
});

describe('githubRunsFetcher', () => {
	const respond =
		(status: number, body: unknown = {}) =>
		async () =>
			new Response(JSON.stringify(body), { status });

	test('queries main push runs at the exact commit with the token', async () => {
		let requested: { url: string; headers: Record<string, string> } | undefined;

		const fetchRuns = githubRunsFetcher('owner/repo', 'token-1', (async (
			url: string,
			init: RequestInit,
		) => {
			requested = { url, headers: init.headers as Record<string, string> };

			return new Response(JSON.stringify({ workflow_runs: [run()] }));
		}) as unknown as typeof fetch);

		expect(await fetchRuns('ci.yml', commit)).toEqual([run()]);
		expect(requested?.url).toBe(
			`https://api.github.com/repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${commit}&event=push&branch=main&per_page=100`,
		);
		expect(requested?.headers.authorization).toBe('Bearer token-1');
	});

	test('server errors, rate limits and network failures are transient', async () => {
		for (const request of [
			respond(502),
			respond(429),
			async () => {
				throw new Error('socket hang up');
			},
		]) {
			const fetchRuns = githubRunsFetcher('o/r', 't', request as unknown as typeof fetch);

			await expect(fetchRuns('ci.yml', commit)).rejects.toBeInstanceOf(TransientApiError);
		}
	});

	test('client errors and malformed bodies fail closed', async () => {
		const notFound = githubRunsFetcher('o/r', 't', respond(404) as unknown as typeof fetch);

		await expect(notFound('ci.yml', commit)).rejects.toThrow('HTTP 404');
		await expect(notFound('ci.yml', commit)).rejects.not.toBeInstanceOf(TransientApiError);

		const malformed = githubRunsFetcher('o/r', 't', respond(200, {}) as unknown as typeof fetch);

		await expect(malformed('ci.yml', commit)).rejects.toThrow('Unexpected ci.yml runs response.');
	});
});

describe('pre-tag admission', () => {
	const options = { commit, main: commit, clean: true, fetchRuns: async () => [run()] };

	test('requires a clean checkout at the exact live main tip', async () => {
		for (const bad of [{ clean: false }, { main: 'b'.repeat(40) }, { commit: '', main: '' }]) {
			await expect(checkTagAdmission({ ...options, ...bad })).rejects.toThrow('clean checkout');
		}
	});

	test('reports both skipped push workflows without waiting or dispatching', async () => {
		const queried: string[] = [];

		await expect(
			checkTagAdmission({
				...options,
				fetchRuns: async (workflow, sha) => {
					queried.push(workflow);
					expect(sha).toBe(commit);

					return [];
				},
			}),
		).rejects.toThrow(/Do not tag .*ci.yml \(not started\).*security.yml \(not started\)/);
		expect(queried).toEqual(['ci.yml', 'security.yml']);
	});

	test('rejects alternate events, failed runs, missing Security and transient API failures', async () => {
		for (const security of [
			[],
			[run({ event: 'workflow_dispatch' })],
			[run({ event: 'pull_request' })],
			[run({ conclusion: 'failure' })],
			[run({ head_sha: 'b'.repeat(40) })],
			[run({ status: 'queued' })],
		]) {
			await expect(
				checkTagAdmission({
					...options,
					fetchRuns: async (workflow) => (workflow === 'ci.yml' ? [run()] : security),
				}),
			).rejects.toThrow('security.yml');
		}

		await expect(
			checkTagAdmission({
				...options,
				fetchRuns: async () => {
					throw new TransientApiError('API unavailable');
				},
			}),
		).rejects.toThrow('API unavailable');
	});

	test('admits only after both exact push runs succeed', async () => {
		await expect(checkTagAdmission(options)).resolves.toBeUndefined();
	});
});
