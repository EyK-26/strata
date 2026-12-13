import type { LogLevel, LogSink } from './logger';

interface BufferedLogOptions {
	readonly maxEntries?: number;
	readonly maxBytes?: number;
	readonly flushTimeoutMs?: number;
	/** Closing an externally supplied sink is an explicit ownership decision. */
	readonly closeSink?: boolean;
	/** Defer output until the application has registered ownership. */
	readonly startPaused?: boolean;
}

function positive(value: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`Invalid ${name}.`);
	}

	return value;
}

// Observe background rejections while preserving the original promise for flush and close.
const observeFailure = () => {};

/** A per-owner bounded queue. Newest lines are dropped while the output is saturated. */
class BufferedLogSink implements LogSink {
	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private readonly timeout: number;
	private readonly closeSink: boolean;
	private readonly queue: Array<{ line: string; level: LogLevel; bytes: number }> = [];
	private pendingEntries = 0;
	private pendingBytes = 0;
	private dropped = 0;
	private failed = 0;
	private written = 0;
	private accepting = true;
	private paused: boolean;
	private pumping?: Promise<void>;
	private flushing?: Promise<void>;
	private closing?: Promise<void>;

	constructor(
		private readonly sink: LogSink,
		options: BufferedLogOptions = {},
	) {
		this.maxEntries = positive(options.maxEntries ?? 256, 'maxEntries');
		this.maxBytes = positive(options.maxBytes ?? 262_144, 'maxBytes');
		this.timeout = positive(options.flushTimeoutMs ?? 1000, 'flushTimeoutMs');

		if (this.timeout > 2_147_483_647) {
			throw new RangeError('Invalid flushTimeoutMs.');
		}

		this.closeSink = options.closeSink ?? false;
		this.paused = options.startPaused ?? false;
	}

	snapshot() {
		return Object.freeze({
			pendingEntries: this.pendingEntries,
			pendingBytes: this.pendingBytes,
			dropped: this.dropped,
			failed: this.failed,
			written: this.written,
			closed: !this.accepting,
		});
	}

	write(line: string, level: LogLevel): void {
		const bytes = Buffer.byteLength(line) + 1;

		if (
			!this.accepting ||
			this.pendingEntries >= this.maxEntries ||
			this.pendingBytes + bytes > this.maxBytes
		) {
			this.dropped++;

			return;
		}

		this.queue.push({ line, level, bytes });
		this.pendingEntries++;
		this.pendingBytes += bytes;
		this.pump();
	}

	start(): void {
		this.paused = false;

		if (this.accepting && this.queue.length) {
			this.pump();
		}
	}

	private pump(): void {
		if (this.pumping || this.paused) {
			return;
		}

		this.pumping = Promise.resolve()
			.then(async () => {
				let batch = 0;

				let entry = this.queue.shift();

				while (entry) {
					try {
						await this.sink.write(entry.line, entry.level);
						this.written++;
					} catch {
						this.failed++;
					} finally {
						this.pendingEntries--;
						this.pendingBytes -= entry.bytes;
					}

					if (++batch === 64) {
						batch = 0;
						await new Promise<void>((resolve) => setImmediate(resolve));
					}

					entry = this.queue.shift();
				}
			})
			.finally(() => {
				this.pumping = undefined;

				if (this.queue.length) {
					this.pump();
				}
			});
		void this.pumping.catch(observeFailure);
	}

	private bounded(work: Promise<void>): Promise<void> {
		let timer: ReturnType<typeof setTimeout>;

		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error('Log sink flush deadline exceeded.')),
				this.timeout,
			);
		});

		return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
	}

	flush(): Promise<void> {
		if (this.flushing) {
			return this.flushing;
		}

		this.start();
		const work = (async () => {
			while (this.pumping) {
				await this.pumping;
			}

			await this.sink.flush?.();

			if (this.failed) {
				throw new Error('Log sink failed to write one or more entries.');
			}
		})();

		const flushing = this.bounded(work);

		this.flushing = flushing;
		void work
			.finally(() => {
				if (this.flushing === flushing) {
					this.flushing = undefined;
				}
			})
			.catch(observeFailure);
		void flushing.catch(observeFailure);

		return flushing;
	}

	close(): Promise<void> {
		if (this.closing) {
			return this.closing;
		}

		this.start();
		this.accepting = false;
		this.closing = (async () => {
			const errors: unknown[] = [];

			try {
				await this.flush();
			} catch (error) {
				errors.push(error);
			}

			if (this.closeSink) {
				try {
					await this.bounded(Promise.resolve().then(() => this.sink.close?.()));
				} catch (error) {
					errors.push(error);
				}
			}

			if (errors.length) {
				throw new AggregateError(errors, 'Log sink shutdown failed.');
			}
		})();
		void this.closing.catch(observeFailure);

		return this.closing;
	}
}

export type { BufferedLogOptions };
export { BufferedLogSink };
