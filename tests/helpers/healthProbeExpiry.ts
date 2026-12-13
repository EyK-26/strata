/** Observe the bounded health cache expiring without hiding unexpected HTTP failures. */
async function waitForHealthStatus(url: string | URL, status: 200 | 503): Promise<Response> {
	const deadline = performance.now() + 3000;

	while (performance.now() < deadline) {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))),
		});

		if (response.headers.get('cache-control') !== 'no-store') {
			await response.body?.cancel();
			throw new Error('Health responses must remain non-cacheable by HTTP clients.');
		}

		if (response.status === status) {
			return response;
		}

		// Only the previous result is permitted while the application cache expires.
		const body = await response.text();

		const previous = status === 503 ? 200 : 503;

		if (response.status !== previous || body !== (previous === 200 ? 'ok' : 'degraded')) {
			throw new Error(`Unexpected health response during probe expiry: ${response.status}.`);
		}

		await Bun.sleep(20);
	}

	throw new Error(`Health did not reach HTTP ${status} within the probe-cache deadline.`);
}

function waitForHealthDegradation(url: string | URL): Promise<Response> {
	return waitForHealthStatus(url, 503);
}

export { waitForHealthDegradation, waitForHealthStatus };
