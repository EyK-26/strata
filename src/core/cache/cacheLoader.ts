/** All loaders, including uncached bypasses, share capacity and cancellation ownership. */
class CacheLoader {
	private readonly active = new Set<AbortController>();
	private closed = false;

	constructor(
		private readonly capacity: number,
		private readonly timeoutMs: number,
	) {}

	abort(reason: unknown): void {
		for (const controller of this.active) {
			controller.abort(reason);
		}
	}

	close(): void {
		this.closed = true;
		this.abort(new Error('Redis cache store is closed.'));
	}

	async runLoader<T>(
		loader: (signal?: AbortSignal) => Promise<T>,
		run?: (controller: AbortController, load: () => Promise<T>) => Promise<T>,
	): Promise<T> {
		if (this.closed) {
			throw new Error('Redis cache store is closed.');
		}

		if (this.active.size >= this.capacity) {
			throw new Error('Redis cache local fill capacity exceeded.');
		}

		const controller = new AbortController();

		this.active.add(controller);
		let rejectAbort!: () => void;

		const aborted = new Promise<never>((_, reject) => {
			rejectAbort = () => reject(controller.signal.reason);
			controller.signal.addEventListener('abort', rejectAbort, { once: true });
		});

		const timer = setTimeout(
			() => controller.abort(new Error('Redis cache fill deadline exceeded.')),
			this.timeoutMs,
		);

		const load = async () => {
			controller.signal.throwIfAborted();

			return Promise.race([
				Promise.resolve().then(() => {
					controller.signal.throwIfAborted();

					return loader(controller.signal);
				}),
				aborted,
			]);
		};

		try {
			const result = await Promise.race([run ? run(controller, load) : load(), aborted]);

			controller.signal.throwIfAborted();

			return result;
		} finally {
			clearTimeout(timer);
			controller.signal.removeEventListener('abort', rejectAbort);
			this.active.delete(controller);
		}
	}
}

export { CacheLoader };
