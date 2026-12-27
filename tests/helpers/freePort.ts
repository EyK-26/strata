import { randomInt } from 'node:crypto';

// Keep candidates below the common Linux ephemeral client port range.
const firstCandidate = 10000;

const endCandidate = 32768;

/**
 * APP_URL and provider redirects are frozen before the app starts listening.
 * Let the app itself claim the port in one bind. A separate probe cannot
 * reserve it through startup. Only a genuine listen conflict can retry.
 */
export async function bootOnFreePort<T>(
	boot: (port: number, origin: string) => Promise<T>,
	attempts = 5,
	firstPort = randomInt(firstCandidate, endCandidate),
): Promise<{ value: T; port: number; origin: string }> {
	let port = firstPort;

	for (let attempt = 1; ; attempt += 1) {
		const origin = `http://127.0.0.1:${port}`;

		process.env.APP_URL = origin;
		try {
			return { value: await boot(port, origin), port, origin };
		} catch (error) {
			if (attempt >= attempts || !isListenConflict(error)) {
				throw error;
			}

			port = port + 1 >= endCandidate ? firstCandidate : port + 1;
		}
	}
}

/** A port nothing listens on, for a process that has to be told one before it starts. */
export function unusedPort(): number {
	const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

	const { port } = probe;

	probe.stop(true);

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

/** `bootstrap(options)` on a free port: fills in `server.port` and retries listen conflicts. */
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
