// Closed-loop HTTP load generator: N concurrent keep-alive loops for D seconds after a warmup.
// Usage: bun load.ts <url> [concurrency=64] [seconds=8] [warmupSeconds=2] [headersJson]
const [url, c = '64', s = '8', w = '2', headersJson = '{}'] = process.argv.slice(2);
if (!url) throw new Error('url required');
const concurrency = Number(c);
const seconds = Number(s);
const warmup = Number(w);
const headers = JSON.parse(headersJson) as Record<string, string>;

async function phase(durationMs: number, record: boolean) {
	const latencies: number[] = [];
	const statuses = new Map<number, number>();
	let errors = 0;
	const end = performance.now() + durationMs;
	const loop = async () => {
		while (performance.now() < end) {
			const t0 = performance.now();
			try {
				const res = await fetch(url, { headers });
				await res.arrayBuffer();
				const dt = performance.now() - t0;
				if (record) {
					latencies.push(dt);
					statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
				}
			} catch {
				errors++;
			}
		}
	};
	const started = performance.now();
	await Promise.all(Array.from({ length: concurrency }, loop));
	const elapsed = (performance.now() - started) / 1000;
	return { latencies, statuses, errors, elapsed };
}

await phase(warmup * 1000, false);
const { latencies, statuses, errors, elapsed } = await phase(seconds * 1000, true);
latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] ?? NaN;
console.log(
	JSON.stringify({
		url,
		concurrency,
		requests: latencies.length,
		rps: Math.round(latencies.length / elapsed),
		p50: +pct(50).toFixed(3),
		p99: +pct(99).toFixed(3),
		max: +(latencies.at(-1) ?? NaN).toFixed(3),
		statuses: Object.fromEntries(statuses),
		errors,
	}),
);
