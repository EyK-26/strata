/** Observe the bounded health cache expiring without hiding unexpected HTTP failures. */
async function waitForHealthDegradation(url: string | URL): Promise<Response> {
	const deadline = performance.now() + 3000;

	while (performance.now() < deadline) {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))),
		});

		if (response.headers.get('cache-control') !== 'no-store') {
			await response.body?.cancel();
			throw new Error('Health responses must remain non-cacheable by HTTP clients.');
		}

		if (response.status === 503) {
			return response;
		}

		// Only the previous healthy result is permitted while the application cache expires.
		const body = await response.text();

		if (response.status !== 200 || body !== 'ok') {
			throw new Error(`Unexpected health response during probe expiry: ${response.status}.`);
		}

		await Bun.sleep(20);
	}

	throw new Error('Health did not degrade within the bounded probe-cache deadline.');
}

export { waitForHealthDegradation };
