type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T | PromiseLike<T>): void;
	reject(error: unknown): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void;

	let reject!: (error: unknown) => void;

	const promise = new Promise<T>((fulfill, fail) => {
		resolve = fulfill;
		reject = fail;
	});

	return { promise, resolve, reject };
}

/** Observe the original promise; do not replace it or change its rejection semantics. */
function observed<T>(promise: Promise<T>): Promise<T> {
	void promise.catch(() => {});

	return promise;
}

/** Descriptor inspection does not execute a caller's then getter. */
function mayBeThenable(value: unknown): boolean {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false;
	}

	try {
		let current: object | null = value;

		const visited = new Set<object>();

		while (current !== null) {
			if (visited.has(current)) {
				return true;
			}

			visited.add(current);
			const then = Object.getOwnPropertyDescriptor(current, 'then');

			if (then) {
				return !('value' in then) || typeof then.value === 'function';
			}

			current = Object.getPrototypeOf(current);
		}

		return false;
	} catch {
		// Descriptor visibility is only a synchronous-expiration optimization. Native
		// Promise normalization remains authoritative for opaque/proxy return values.
		return true;
	}
}

function leasedOperation<T>(work: () => T | Promise<T>, close: () => void) {
	const result = deferred<T>();

	observed(result.promise);
	void result.promise.then(close, close);

	return {
		promise: result.promise,
		fail(error: unknown): void {
			close();
			result.reject(error);
		},
		invoke(): void {
			try {
				const value = work();

				if (!mayBeThenable(value)) {
					close();
				}

				// Native assimilation reads a callable/accessor candidate; no manual then read.
				result.resolve(value);
			} catch (error) {
				close();
				result.reject(error);
			}
		},
	};
}

export { deferred, leasedOperation, observed };
export type { Deferred };
