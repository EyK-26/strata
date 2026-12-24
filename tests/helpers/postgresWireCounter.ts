/**
 * A TCP relay in front of PostgreSQL that records what the client sends: each executed
 * statement, and the round trip it travelled in. Server replies are held briefly, so whatever
 * a client writes without waiting for a reply arrives before the reply is forwarded.
 */
const REPLY_DELAY_MS = 20;

interface Exchange {
	/** The statements in execution order, with their SQL text. */
	readonly statements: readonly string[];
	/** Times a client wrote after it had received a reply. */
	readonly roundTrips: number;
}

interface Link {
	server?: Bun.Socket<undefined>;
	readonly queued: Buffer[];
	buffered: Buffer;
	started: boolean;
	/** The client's last write has had no reply yet. */
	waiting: boolean;
	/** Prepared statement name to SQL text. */
	readonly prepared: Map<string, string>;
	/** Portal name to SQL text. */
	readonly portals: Map<string, string>;
}

function text(body: Buffer, offset: number): [string, number] {
	const end = body.indexOf(0, offset);

	return [body.toString('utf8', offset, end), end + 1];
}

export function createPostgresWireCounter(databaseUrl: string) {
	const target = new URL(databaseUrl);

	let statements: string[] = [];

	let roundTrips = 0;

	const read = (link: Link) => {
		for (;;) {
			// The startup message carries no type byte.
			const header = link.started ? 5 : 4;

			if (link.buffered.length < header) {
				return;
			}

			const size = link.buffered.readInt32BE(header - 4) + header - 4;

			if (link.buffered.length < size) {
				return;
			}

			const type = link.started ? String.fromCharCode(link.buffered[0] ?? 0) : '';

			const body = link.buffered.subarray(header, size);

			link.buffered = link.buffered.subarray(size);
			link.started = true;

			if (type === 'Q') {
				statements.push(text(body, 0)[0]);
			} else if (type === 'P') {
				const [name, next] = text(body, 0);

				link.prepared.set(name, text(body, next)[0]);
			} else if (type === 'B') {
				const [portal, next] = text(body, 0);

				link.portals.set(portal, link.prepared.get(text(body, next)[0]) ?? '');
			} else if (type === 'E') {
				statements.push(link.portals.get(text(body, 0)[0]) ?? '');
			}
		}
	};

	const listener = Bun.listen<Link>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(client) {
				const link: Link = {
					queued: [],
					buffered: Buffer.alloc(0),
					started: false,
					waiting: false,
					prepared: new Map(),
					portals: new Map(),
				};

				client.data = link;
				void Bun.connect<undefined>({
					hostname: target.hostname,
					port: Number(target.port || 5432),
					socket: {
						data(_server, chunk) {
							const reply = Buffer.from(chunk);

							setTimeout(() => {
								link.waiting = false;
								client.write(reply);
							}, REPLY_DELAY_MS);
						},
						close: () => void client.end(),
					},
				}).then((server) => {
					link.server = server;

					for (const chunk of link.queued.splice(0)) {
						server.write(chunk);
					}
				});
			},
			data(client, chunk) {
				const link = client.data;

				const sent = Buffer.from(chunk);

				if (!link.waiting) {
					roundTrips++;
					link.waiting = true;
				}

				link.buffered = Buffer.concat([link.buffered, sent]);
				read(link);

				if (link.server) {
					link.server.write(sent);
				} else {
					link.queued.push(sent);
				}
			},
			close(client) {
				client.data.server?.end();
			},
		},
	});

	const url = new URL(databaseUrl);

	url.hostname = '127.0.0.1';
	url.port = String(listener.port);

	return {
		/** `databaseUrl` through the relay. */
		url: url.href,
		/** What clients sent while `work` ran. */
		async record<T>(work: () => Promise<T>): Promise<Exchange & { result: T }> {
			statements = [];
			roundTrips = 0;
			const result = await work();

			return { result, statements, roundTrips };
		},
		stop: () => listener.stop(true),
	};
}
