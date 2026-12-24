import type { Server } from 'bun';

/** How long a draining server keeps its connections once it has no request left to answer. */
const DEFAULT_IDLE_CONNECTION_GRACE_MS = 2000;

const POLL_MS = 50;

type DrainingServer = Pick<Server<unknown>, 'pendingRequests' | 'pendingWebSockets' | 'stop'>;

interface IdleConnectionOptions {
	/** `false` leaves the connections to Bun's own drain. */
	readonly graceMs?: number | false;
	readonly now?: () => number;
	readonly sleep?: (ms: number) => Promise<unknown>;
}

function assertIdleConnectionGrace(graceMs: number | false): void {
	if (graceMs !== false && (!Number.isFinite(graceMs) || graceMs < 0)) {
		throw new RangeError('Idle connection grace must be false or a non-negative number of ms.');
	}
}

/**
 * Settles as the drain of `server.stop(false)` does, closing connections with no request pending
 * along the way: one that never sent a byte, or one stopped before its headers were complete.
 * Bun's drain waits about ten seconds for those, its timeout for a request to arrive. They are
 * closed once no request, handler or WebSocket has been pending for the grace period, which
 * leaves time to send the tail of the last response.
 */
async function closeIdleConnections(
	server: DrainingServer,
	active: ReadonlySet<unknown>,
	draining: Promise<void>,
	{
		graceMs = DEFAULT_IDLE_CONNECTION_GRACE_MS,
		now = () => performance.now(),
		sleep = Bun.sleep,
	}: IdleConnectionOptions,
): Promise<void> {
	if (graceMs === false) {
		return draining;
	}

	let open = true;

	const closed = () => {
		open = false;
	};

	const settled = draining.then(closed, closed);

	// Lets an already finished drain be seen before anything is waited for.
	await Promise.resolve();

	let idleSince: number | undefined;

	while (open) {
		if (server.pendingRequests || server.pendingWebSockets || active.size) {
			idleSince = undefined;
		} else {
			idleSince ??= now();

			if (now() - idleSince >= graceMs) {
				return server.stop(true);
			}
		}

		await Promise.race([settled, sleep(POLL_MS)]);
	}

	return draining;
}

export { assertIdleConnectionGrace, closeIdleConnections };
export type { IdleConnectionOptions };
