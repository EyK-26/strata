type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Asks `/ready` until the application is, as an orchestrator does: a probe of a starved machine,
 * the first above all, can miss its second and answer 503 once. Returns the last answer.
 */
export async function awaitReady(
	origin: string,
	send: Fetch = fetch,
	timeoutMs = 30_000,
): Promise<Response> {
	const deadline = Date.now() + timeoutMs;

	for (;;) {
		const response = await send(`${origin}/ready`, { signal: AbortSignal.timeout(5000) });

		if (response.ok || Date.now() >= deadline) {
			return response;
		}

		await Bun.sleep(100);
	}
}
