/**
 * A TCP relay in front of PostgreSQL that records what the client sends: each executed
 * statement, and the round trip it travelled in. Server replies are held briefly, so whatever
 * a client writes without waiting for a reply arrives before the reply is forwarded.
 */
const REPLY_DELAY_MS = 20;

interface Exchange {
	/** The statements in execution order, with their SQL text. */
	readonly statements: readonly string[];
	/** The parameters each statement was bound with: text, and integers in digits. */
	readonly parameters: readonly (readonly (string | null)[])[];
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
	/** Portal name to SQL text and bound parameters. */
	readonly portals: Map<string, { sql: string; parameters: (string | null)[] }>;
}

function text(body: Buffer, offset: number): [string, number] {
	const end = body.indexOf(0, offset);

	return [body.toString('utf8', offset, end), end + 1];
}

/** The parameter values of a Bind message, from the format codes onward. */
function boundParameters(body: Buffer, offset: number): (string | null)[] {
	const formats = body.readInt16BE(offset);

	let at = offset + 2 + formats * 2;

	const count = body.readInt16BE(at);

	const values: (string | null)[] = [];

	at += 2;

	for (let index = 0; index < count; index++) {
		const length = body.readInt32BE(at);

		at += 4;

		// One format code per parameter, 1 for binary.
		const integer =
			length === 4 && index < formats && body.readInt16BE(offset + 2 + index * 2) === 1;

		if (length < 0) {
			values.push(null);
		} else {
			values.push(integer ? String(body.readInt32BE(at)) : body.toString('utf8', at, at + length));
		}

		at += Math.max(length, 0);
	}

	return values;
}

/** A test that counts statements alone, not round trips, sets `replyDelayMs` to 0.
 *
 * Not for messages of several megabytes: a write that the socket takes only in part loses the rest. */
export function createPostgresWireCounter(databaseUrl: string, replyDelayMs = REPLY_DELAY_MS) {
	const target = new URL(databaseUrl);

	let statements: string[] = [];

	let parameters: (string | null)[][] = [];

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
				parameters.push([]);
			} else if (type === 'P') {
				const [name, next] = text(body, 0);

				link.prepared.set(name, text(body, next)[0]);
			} else if (type === 'B') {
				const [portal, next] = text(body, 0);

				const [name, formats] = text(body, next);

				link.portals.set(portal, {
					sql: link.prepared.get(name) ?? '',
					parameters: boundParameters(body, formats),
				});
			} else if (type === 'E') {
				const portal = link.portals.get(text(body, 0)[0]);

				statements.push(portal?.sql ?? '');
				parameters.push(portal?.parameters ?? []);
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

							const forward = () => {
								link.waiting = false;
								client.write(reply);
							};

							// A timer of 0 ms still takes a turn, and an application asks a thousand times.
							if (replyDelayMs) {
								setTimeout(forward, replyDelayMs);
							} else {
								forward();
							}
						},
						// After the replies that are still held: the last one can say why.
						close: () => void setTimeout(() => client.end(), replyDelayMs),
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
		/** The same for every login of one server, by name. */
		through: (urls: Readonly<Record<string, string>>): Record<string, string> =>
			Object.fromEntries(
				Object.entries(urls).map(([name, value]) => {
					const login = new URL(value);

					login.host = url.host;

					return [name, login.href];
				}),
			),
		/** What clients sent while `work` ran. */
		async record<T>(work: () => Promise<T>): Promise<Exchange & { result: T }> {
			statements = [];
			parameters = [];
			roundTrips = 0;
			const result = await work();

			return { result, statements, parameters, roundTrips };
		},
		stop: () => listener.stop(true),
	};
}
