import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

interface HttpWorkload {
	url: URL;
	concurrency: number;
	durationMs: number;
	request?: RequestInit;
	verify(status: number, body: string, headers: Headers): void;
}

export function latencyPercentiles(values: readonly number[]) {
	const sorted = values.toSorted((a, b) => a - b);

	function nearestRank(fraction: number) {
		const value = sorted[Math.ceil(sorted.length * fraction) - 1];

		assert(value !== undefined);

		return Number(value.toFixed(3));
	}

	return { p50: nearestRank(0.5), p95: nearestRank(0.95), p99: nearestRank(0.99) };
}

export async function serverCpuTicks(pid: number) {
	const stat = await readFile(`/proc/${pid}/stat`, 'utf8');

	// comm can contain spaces and closing parentheses. The remaining fields start at state.
	const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');

	const user = Number(fields[11]);

	const system = Number(fields[12]);

	assert(Number.isFinite(user) && Number.isFinite(system), 'Cannot read Linux process CPU');

	return user + system;
}

export async function runHttpPhase(workload: HttpWorkload) {
	const { url, concurrency, durationMs, request, verify } = workload;

	const samples: number[] = [];

	const start = performance.now();

	const deadline = start + durationMs;

	async function client() {
		while (performance.now() < deadline) {
			const sent = performance.now();

			const response = await fetch(url, {
				...request,
				redirect: 'manual',
				signal: AbortSignal.timeout(10_000),
			});

			const body = await response.text();

			samples.push(performance.now() - sent);
			verify(response.status, body, response.headers);
		}
	}

	await Promise.all(Array.from({ length: concurrency }, client));

	const elapsedMs = performance.now() - start;

	return {
		requests: samples.length,
		elapsedMs,
		requestsPerSecond: Math.round((samples.length * 1000) / elapsedMs),
		latencyMs: latencyPercentiles(samples),
	};
}

export function verifyMinimalResponse(
	status: number,
	body: string,
	headers: Headers,
	bare = false,
) {
	assert.equal(status, 200);
	assert.equal(body, '{"ok":true}');

	if (!bare) {
		assert.equal(headers.get('x-bench'), 'passed', 'Benchmark middleware did not run');
		assert.equal(headers.get('x-content-type-options'), 'nosniff', 'Missing response policy');
		assert(headers.get('x-request-id'), 'Missing request identity');
	}
}

export function assertCpuBudget(samples: readonly number[], maximum: number) {
	assert(
		samples.length && samples.every((sample) => Number.isFinite(sample) && sample > 0),
		'No measurable CPU sample. Verify the listening Bun process ID.',
	);
	const medianCpuUs = latencyPercentiles(samples).p50;

	assert(medianCpuUs <= maximum, `Server CPU ${medianCpuUs} µs exceeded ${maximum} µs`);

	return medianCpuUs;
}

if (import.meta.main) {
	const [, , target, pidArgument, maximumArgument, ...extra] = process.argv;

	const bare = maximumArgument === '--bare';

	assert(
		target && pidArgument && !extra.length,
		'Usage: bun scripts/bench-http.ts URL SERVER_PID [MAX_CPU_US|--bare]',
	);
	const url = new URL(target);

	const pid = Number(pidArgument);

	const maximumCpuUs = bare ? Number.MAX_VALUE : Number(maximumArgument ?? 350);

	assert(url.protocol === 'http:' && url.hostname === '127.0.0.1', 'Use a loopback HTTP server');
	assert(
		Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid,
		'Use the separate server PID',
	);
	assert(Number.isFinite(maximumCpuUs) && maximumCpuUs > 0, 'Use a positive CPU budget');

	const clock = Bun.spawnSync(['getconf', 'CLK_TCK']);

	const ticksPerSecond = Number(clock.stdout.toString());

	assert(clock.exitCode === 0 && ticksPerSecond > 0, 'Cannot read Linux CPU clock frequency');

	const workload: HttpWorkload = {
		url,
		concurrency: 32,
		durationMs: 2000,
		verify(status, body, headers) {
			verifyMinimalResponse(status, body, headers, bare);
		},
	};

	await runHttpPhase(workload);

	const cpuSamples: number[] = [];

	const throughputs: number[] = [];

	for (let trial = 0; trial < 3; trial++) {
		const before = await serverCpuTicks(pid);

		const result = await runHttpPhase({ ...workload, durationMs: 3000 });

		const after = await serverCpuTicks(pid);

		const cpuUsPerRequest = (1_000_000 * (after - before)) / ticksPerSecond / result.requests;

		cpuSamples.push(cpuUsPerRequest);
		throughputs.push(result.requestsPerSecond);
		console.log(JSON.stringify({ trial: trial + 1, ...result, cpuUsPerRequest }));
	}

	const medianCpuUs = assertCpuBudget(cpuSamples, maximumCpuUs);

	console.log(
		JSON.stringify({
			profile: bare ? 'bare' : 'app',
			medianCpuUs,
			medianRequestsPerSecond: latencyPercentiles(throughputs).p50,
		}),
	);
}
