import { listen, SQL } from 'bun';

/** A real Bun SQL connection-refused failure, from a loopback port that no longer listens. */
export async function refusedSqlError(): Promise<unknown> {
	const peer = listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });

	const port = peer.port;

	peer.stop(true);
	const sql = new SQL({
		url: `postgres://synthetic:synthetic-db-password@127.0.0.1:${port}/db`,
		connectionTimeout: 2,
	});

	try {
		return await sql`SELECT 1`.then(
			() => {
				throw new Error('Expected a refused connection');
			},
			(error: unknown) => error,
		);
	} finally {
		await sql.close({ timeout: 0 });
	}
}
