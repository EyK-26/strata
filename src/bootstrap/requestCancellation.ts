// Until a consumer requests the composed signal, a read only needs a
// cancellation checkpoint. The entry exists strictly while its timer is
// armed. Timeout and disconnect remove it before running any user callbacks.
const pendingReads = new WeakMap<Request, { client: AbortSignal; get: () => AbortSignal }>();

export function checkRequestActive(request: Request): void {
	const pending = pendingReads.get(request);

	if (pending && Object.getOwnPropertyDescriptor(request, 'signal')?.get === pending.get) {
		pending.client.throwIfAborted();

		return;
	}

	request.signal.throwIfAborted();
}

export function bindDeadline(request: Request, client: AbortSignal) {
	let controller: AbortController | undefined;

	let signal: AbortSignal | undefined;

	const get = () => {
		if (!signal) {
			controller = new AbortController();
			signal = AbortSignal.any([client, controller.signal]);
		}

		return signal;
	};

	// Preserve the Bun request object and late disconnects on returned streams.
	Object.defineProperty(request, 'signal', { get, configurable: true });
	const read = request.method === 'GET' || request.method === 'HEAD';

	if (read) {
		pendingReads.set(request, { client, get });
	}

	return {
		detach(reason?: DOMException) {
			if (read) {
				pendingReads.delete(request);
			}

			if (reason) {
				if (controller) {
					controller.abort(reason);
				} else {
					signal = AbortSignal.abort(reason);
				}
			} else {
				signal ??= client;
			}
		},
	};
}
