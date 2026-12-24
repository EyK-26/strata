/**
 * TCP relays in front of PostgreSQL and Redis that record which logins connect, so a test can
 * say what a command opened from the outside, whatever code inside it did the opening.
 */

/** The `user` of a PostgreSQL startup message; undefined for TLS negotiation and other traffic. */
function startupUser(chunk: Buffer): string | undefined {
	if (chunk.length < 9 || chunk.readInt32BE(4) !== 196_608) {
		return undefined;
	}

	const fields = chunk.toString('utf8', 8, chunk.readInt32BE(0)).split('\0');

	const index = fields.findIndex((field, position) => position % 2 === 0 && field === 'user');

	return index < 0 ? undefined : fields[index + 1];
}

/** Writes to a socket in order, holding what it would not take until it drains. */
function outbox() {
	const pending: Buffer[] = [];

	let socket: Bun.Socket<unknown> | undefined;

	let ending = false;

	const flush = () => {
		if (!socket) {
			return;
		}

		for (let chunk = pending[0]; chunk; chunk = pending[0]) {
			const written = socket.write(chunk);

			if (written >= 0 && written < chunk.length) {
				pending[0] = chunk.subarray(written);

				return;
			}

			pending.shift();
		}

		if (ending) {
			socket.end();
		}
	};

	return {
		flush,
		attach(target: Bun.Socket<unknown>) {
			socket = target;
			flush();
		},
		write(chunk: Buffer) {
			// The socket reuses the buffer it hands to `data`.
			pending.push(Buffer.from(chunk));
			flush();
		},
		/** Close once everything written so far has left. */
		end() {
			ending = true;
			flush();
		},
	};
}

function relay(target: URL, defaultPort: number, seen: (chunk: Buffer) => void) {
	type Link = { readonly toServer: Outbox; readonly toClient: Outbox };

	return Bun.listen<Link>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(client) {
				const link: Link = { toServer: outbox(), toClient: outbox() };

				client.data = link;
				link.toClient.attach(client);
				Bun.connect<undefined>({
					hostname: target.hostname,
					port: Number(target.port || defaultPort),
					socket: {
						open: (server) => link.toServer.attach(server),
						data: (_server, chunk) => link.toClient.write(chunk),
						drain: () => link.toServer.flush(),
						close: () => link.toClient.end(),
					},
				}).catch(() => client.end());
			},
			data(client, chunk) {
				seen(chunk);
				client.data.toServer.write(chunk);
			},
			drain: (client) => client.data.toClient.flush(),
			close: (client) => client.data.toServer.end(),
		},
	});
}

type Outbox = ReturnType<typeof outbox>;

/**
 * One relay per service. `through(url)` is `url` pointed at its relay; `opened()` is what has
 * connected since the last `reset()`: each PostgreSQL login once, then `redis`.
 */
export function createConnectionRecorder(services: { postgres: string; redis: string }) {
	const logins = new Set<string>();

	let redis = false;

	const postgresRelay = relay(new URL(services.postgres), 5432, (chunk) => {
		const user = startupUser(chunk);

		if (user !== undefined) {
			logins.add(user);
		}
	});

	const redisRelay = relay(new URL(services.redis), 6379, () => {
		redis = true;
	});

	return {
		through(url: string): string {
			const rewritten = new URL(url);

			rewritten.hostname = '127.0.0.1';
			rewritten.port = String(
				rewritten.protocol.startsWith('redis') ? redisRelay.port : postgresRelay.port,
			);

			return rewritten.href;
		},
		opened(): string[] {
			return [...[...logins].sort(), ...(redis ? ['redis'] : [])];
		},
		reset(): void {
			logins.clear();
			redis = false;
		},
		stop(): void {
			postgresRelay.stop(true);
			redisRelay.stop(true);
		},
	};
}
