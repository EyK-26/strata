/**
 * Boot a generated app on a free loopback port.
 *
 * The app reads APP_URL at boot, so the port must be chosen before binding: probe
 * port 0, release it, then bind. Another process can take the port in between
 * (common when test files run in parallel), so a listen conflict retries with a
 * fresh port. Anything derived from the origin belongs inside `boot`.
 */
export async function bootOnFreePort<T>(
	boot: (port: number, origin: string) => Promise<T>,
	attempts = 5,
): Promise<{ value: T; port: number; origin: string }> {
	for (let attempt = 1; ; attempt += 1) {
		const port = await probeFreePort();

		const origin = `http://127.0.0.1:${port}`;

		process.env.APP_URL = origin;
		try {
			return { value: await boot(port, origin), port, origin };
		} catch (error) {
			if (attempt >= attempts || !isListenConflict(error)) {
				throw error;
			}
		}
	}
}

async function probeFreePort(): Promise<number> {
	const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) });

	const port = probe.port;

	await probe.stop(true);

	if (!port) {
		throw new Error('Missing fixture port');
	}

	return port;
}

export function isListenConflict(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		error.code === 'EADDRINUSE' &&
		'syscall' in error &&
		error.syscall === 'listen'
	);
}

/** `bootstrapApp(options)` on a free port: fills in `server.port` and retries listen conflicts. */
export async function bootstrapOnFreePort<
	B extends (options: { server: { port: number } }) => Promise<unknown>,
>(
	bootstrap: B,
	options: { readonly server?: object } & Readonly<Record<string, unknown>>,
): Promise<Awaited<ReturnType<B>>> {
	const { value } = await bootOnFreePort(
		(port) =>
			// The result is whatever this bootstrap returns; an untyped bootstrap stays untyped.
			bootstrap({ ...options, server: { ...options.server, port } }) as Promise<
				Awaited<ReturnType<B>>
			>,
	);

	return value;
}
