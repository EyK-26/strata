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

	return {
		detach(reason?: DOMException) {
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
