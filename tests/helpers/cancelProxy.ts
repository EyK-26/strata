/**
 * A TCP proxy to PostgreSQL that can keep a cancel request from the server, or the server's
 * replies from the client, so a test decides when each arrives. It can also leave the open
 * connections without any answer for good.
 */

/** The code a CancelRequest message carries where a startup message has its protocol version. */
const CANCEL_REQUEST = 80877102;

interface Link {
	upstream?: Bun.Socket<undefined>;
	readonly queued: Buffer[];
	opened: boolean;
	cancel?: boolean;
	stalled?: boolean;
}

function cancelProxy(databaseUrl: string) {
	const target = new URL(databaseUrl);

	let holding = false;

	let cancels = 0;

	const held: (() => void)[] = [];

	const links: Link[] = [];

	let withheld: (() => void)[] | undefined;

	const requested = Promise.withResolvers<void>();

	const server = Bun.listen<Link>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(client) {
				const link: Link = { queued: [], opened: false };

				client.data = link;
				links.push(link);
				void Bun.connect<undefined>({
					hostname: target.hostname,
					port: Number(target.port || 5432),
					socket: {
						open(upstream) {
							link.upstream = upstream;

							for (const chunk of link.queued.splice(0)) {
								upstream.write(chunk);
							}
						},
						data(_upstream, chunk) {
							if (link.stalled) {
								return;
							}

							if (withheld) {
								const bytes = Buffer.from(chunk);

								withheld.push(() => client.write(bytes));
							} else {
								client.write(chunk);
							}
						},
						close() {
							client.end();
						},
					},
				});
			},
			data(client, chunk) {
				const link = client.data;

				const bytes = Buffer.from(chunk);

				const forward = () => {
					if (link.upstream) {
						link.upstream.write(bytes);
					} else {
						link.queued.push(bytes);
					}
				};

				const cancel =
					!link.opened && bytes.length === 16 && bytes.readInt32BE(4) === CANCEL_REQUEST;

				link.opened = true;
				link.cancel ||= cancel;

				if (!cancel) {
					forward();

					return;
				}

				cancels++;
				requested.resolve();

				if (holding) {
					held.push(forward);
				} else {
					forward();
				}
			},
			close(client) {
				// The server closes a cancel request's connection once it has taken it.
				if (!client.data.cancel || held.length === 0) {
					client.data.upstream?.end();
				}
			},
		},
	});

	const url = new URL(databaseUrl);

	url.hostname = '127.0.0.1';
	url.port = String(server.port);

	return {
		url: url.href,
		get cancels() {
			return cancels;
		},
		holdCancels() {
			holding = true;
		},
		/** The connections open now get no further reply; later ones are served. */
		stall() {
			for (const link of links) {
				link.stalled = true;
			}
		},
		holdReplies() {
			withheld = [];
		},
		/** Delivers the replies held back, and holds no more. */
		deliver() {
			for (const send of withheld?.splice(0) ?? []) {
				send();
			}

			withheld = undefined;
		},
		/** Resolves once the client has sent a cancel request. */
		cancelRequested: () => requested.promise,
		/** Gives the server the cancel requests held back so far, and holds no more. */
		forward() {
			holding = false;

			for (const send of held.splice(0)) {
				send();
			}
		},
		stop: () => server.stop(true),
	};
}

type CancelProxy = ReturnType<typeof cancelProxy>;

export type { CancelProxy };
export { cancelProxy };
