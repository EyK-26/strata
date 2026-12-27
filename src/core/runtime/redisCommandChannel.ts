import { RedisClient } from 'bun';

/**
 * What a channel's work may use: commands only, never the connection's lifecycle. Strata owns
 * this shape, so its published types do not change with the consumer's `bun-types`; a Bun
 * `RedisClient` satisfies it.
 */
interface RedisCommandClient {
	send(command: string, args: string[]): Promise<unknown>;
}

/** A connection the channel opens, and so may close. */
interface RedisChannelConnection extends RedisCommandClient {
	readonly connected?: boolean;
	close(): void;
}

interface RedisCommandChannelOptions {
	readonly redisUrl: string;
	/** Bounds one `run`: connecting, every command it sends and checking the replies. */
	readonly timeoutMs: number;
	/** A borrowed client. The channel bounds and fences calls on it but never retires or closes it. */
	readonly client?: RedisCommandClient;
	/** Opens an owned connection; tests substitute a synthetic one. */
	readonly connect?: (url: string, timeoutMs: number) => RedisChannelConnection;
	/** The error a run that misses its deadline rejects with. */
	readonly deadlineError: () => Error;
	/** The error every run rejects with once the channel is closed. */
	readonly closedError: () => Error;
	/** Called once for each owned connection the channel retires, with the failure that retired it. */
	readonly onRetire?: (reason: unknown) => void;
}

interface RedisCommandChannel {
	/**
	 * Runs one operation's commands on a healthy connection within the deadline. Any failure,
	 * the deadline, a Redis error reply or a reply `work` rejects, retires that connection.
	 * Once the run has ended, the client it gave `work` sends nothing more.
	 */
	run<T>(work: (client: RedisCommandClient) => Promise<T> | T): Promise<T>;
	readonly closed: boolean;
	/** Rejects every pending run, refuses later ones and closes every owned connection. */
	close(): void;
}

const MAX_TIMER_MS = 2_147_483_647;

function openRedisConnection(url: string, timeoutMs: number): RedisChannelConnection {
	// The channel replaces failed connections itself. A client that reconnected on its own
	// could resend a command that may already have run.
	return new RedisClient(url, {
		autoReconnect: false,
		maxRetries: 0,
		connectionTimeout: timeoutMs,
	});
}

type OwnedConnection = {
	readonly connection: RedisChannelConnection;
	active: number;
	retired: boolean;
	closed: boolean;
};

/**
 * The one Redis connection policy for every store that owns its connection:
 *
 * - commands share one connection until a command on it fails;
 * - a failed command is never replayed, and its connection is retired: no new command uses it;
 * - a retired connection closes when its last pending command settles, so a failure never
 *   cancels another caller's command (each is bounded by its own deadline);
 * - closing the channel rejects every pending command at once and refuses later ones, even
 *   when a reply has already arrived but not yet been handed back.
 */
function createRedisCommandChannel(options: RedisCommandChannelOptions): RedisCommandChannel {
	const { timeoutMs } = options;

	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) {
		throw new RangeError('Invalid Redis command timeout.');
	}

	const connect = options.connect ?? openRedisConnection;

	const closing = new AbortController();

	const owned = new Set<OwnedConnection>();

	let current: OwnedConnection | undefined;

	const closeConnection = (entry: OwnedConnection) => {
		if (entry.closed) {
			return;
		}

		entry.closed = true;
		owned.delete(entry);
		entry.connection.close();
	};

	const retire = (entry: OwnedConnection, reason: unknown) => {
		if (entry.retired) {
			return;
		}

		entry.retired = true;

		if (current === entry) {
			current = undefined;
		}

		options.onRetire?.(reason);
	};

	const acquire = (): OwnedConnection => {
		// Bun can observe an idle socket closing between commands. Replace it
		// before sending anything. Never replay a command with an unknown outcome.
		if (current && current.active === 0 && current.connection.connected === false) {
			const idle = current;

			retire(
				idle,
				Object.assign(new Error('Redis connection closed while idle.'), {
					code: 'ERR_REDIS_CONNECTION_CLOSED',
				}),
			);
			closeConnection(idle);
		}

		if (!current) {
			current = {
				connection: connect(options.redisUrl, timeoutMs),
				active: 0,
				retired: false,
				closed: false,
			};
			owned.add(current);
		}

		current.active++;

		return current;
	};

	return {
		get closed() {
			return closing.signal.aborted;
		},
		async run<T>(work: (client: RedisCommandClient) => Promise<T> | T): Promise<T> {
			if (closing.signal.aborted) {
				throw options.closedError();
			}

			let entry: OwnedConnection | undefined;

			let client = options.client;

			if (!client) {
				entry = acquire();
				client = entry.connection;
			}

			const target = client;

			let ended = false;

			// Work outlives a run that timed out: a command it sends then must not reach Redis.
			const fenced: RedisCommandClient = {
				send: (command, args) =>
					ended ? Promise.reject(options.deadlineError()) : target.send(command, args),
			};

			let timer: ReturnType<typeof setTimeout> | undefined;

			let onClose: (() => void) | undefined;

			try {
				const result = await Promise.race([
					// Starts after the caller's turn, so a close in that turn sends nothing.
					Promise.resolve().then(() => {
						if (closing.signal.aborted) {
							throw options.closedError();
						}

						return work(fenced);
					}),
					new Promise<never>((_resolve, reject) => {
						timer = setTimeout(() => reject(options.deadlineError()), timeoutMs);
					}),
					new Promise<never>((_resolve, reject) => {
						onClose = () => reject(options.closedError());
						closing.signal.addEventListener('abort', onClose, { once: true });
					}),
				]);

				// A close that lands while the reply travels back still refuses it.
				if (closing.signal.aborted) {
					throw options.closedError();
				}

				return result;
			} catch (error) {
				if (entry && !closing.signal.aborted) {
					retire(entry, error);
				}

				throw error;
			} finally {
				ended = true;
				clearTimeout(timer);

				if (onClose) {
					closing.signal.removeEventListener('abort', onClose);
				}

				if (entry) {
					entry.active--;

					if (entry.retired && entry.active === 0) {
						closeConnection(entry);
					}
				}
			}
		},
		close() {
			if (closing.signal.aborted) {
				return;
			}

			closing.abort();
			current = undefined;

			for (const entry of [...owned]) {
				closeConnection(entry);
			}
		},
	};
}

export type { RedisChannelConnection, RedisCommandChannel, RedisCommandClient };
export { createRedisCommandChannel };
