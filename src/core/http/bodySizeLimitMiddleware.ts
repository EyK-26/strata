import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import { PayloadTooLargeError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';

type BodyGuard = {
	maxBytes: number;
	consumed: number;
	exceeded: boolean;
	readonly streaming: boolean;
	dispose(reason?: unknown, retainedBody?: ReadableStream | null): void;
};

const guards = new WeakMap<Request, BodyGuard>();

// A source cancellation can be asynchronous. Its completion must not delay an HTTP response.
function releaseBody(body: ReadableStream | null, reason?: unknown): void {
	if (body && !body.locked) {
		void body.cancel(reason).catch(() => undefined);
	}
}

// Keep the native Request identity (requestIP/timeout/upgrade) and route metadata.
// A zero-sized queue means the wrapper starts reading only when a consumer asks for data.
function guardBody(
	request: Request,
	body: ReadableStream<Uint8Array | string>,
	maxBytes: number,
): BodyGuard {
	const signal = request.signal;

	let branches: Set<Request> | undefined;

	const openReader = () => body.getReader();

	let reader: ReturnType<typeof openReader> | undefined;

	let stopped = false;

	let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

	let bounded: Request | undefined;

	let buffering = false;

	let closedReason: unknown;

	// Enforce the same cumulative limit before either consumer sees a chunk.
	const count = (value: Uint8Array | string): Uint8Array => {
		const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;

		state.consumed += bytes.byteLength;

		if (state.consumed > state.maxBytes) {
			state.exceeded = true;
			throw new PayloadTooLargeError(`Request body exceeds the ${state.maxBytes} byte limit.`);
		}

		return bytes;
	};

	const onAbort = () => state.dispose(signal.reason);

	// The wrapper closes or errors before source cleanup starts.
	const stopSource = (reason?: unknown, cancel = true) => {
		stopped = true;
		closedReason = reason;
		signal.removeEventListener('abort', onAbort);

		if (reader) {
			if (cancel) {
				void reader.cancel(reason).catch(() => undefined);
			}

			reader.releaseLock();
			reader = undefined;
		} else if (cancel) {
			releaseBody(body, reason);
		}
	};

	const state: BodyGuard = {
		maxBytes,
		consumed: 0,
		exceeded: false,
		get streaming() {
			return bounded !== undefined;
		},
		dispose(reason, retainedBody) {
			// A fully consumed body has nothing to abort. Avoid constructing a
			// DOMException and stack for every successful JSON request.
			if (stopped && (!branches || branches.size <= 1)) {
				branches = undefined;

				return;
			}

			const cause =
				reason === undefined ? new DOMException('Request body is closed.', 'AbortError') : reason;

			if (!stopped && !retainedBody) {
				streamController?.error(cause);
				stopSource(cause);
			}

			if (!branches) {
				return;
			}

			for (const branch of branches) {
				if (branch.body !== retainedBody) {
					releaseBody(branch.body, cause);
				}
			}

			branches.clear();
		},
	};

	// Direct JSON and validation reads need neither a second Request nor a
	// forwarding stream. Lock the source synchronously, then copy chunks into
	// a bounded native buffer. Never use a declared length for allocation.
	const buffer = async (): Promise<ArrayBuffer> => {
		if (buffering) {
			throw new TypeError('Body already used');
		}

		if (stopped) {
			throw closedReason;
		}

		reader = openReader();
		buffering = true;
		// Single-chunk requests only need one detached copy. A producer can reuse
		// its backing store on the next pull, so never retain a view into the source.
		let first: Uint8Array<ArrayBuffer> | undefined;

		let sink: Bun.ArrayBufferSink | undefined;

		try {
			for (;;) {
				const chunk = await reader.read();

				if (stopped) {
					throw closedReason;
				}

				if (chunk.done) {
					// The consumed Fetch body stays disturbed and locked.
					stopped = true;
					signal.removeEventListener('abort', onAbort);

					return sink ? new Uint8Array(sink.end()).buffer : (first?.buffer ?? new ArrayBuffer(0));
				}

				const bytes = count(chunk.value);

				if (sink) {
					sink.write(bytes);
				} else if (first) {
					sink = new Bun.ArrayBufferSink();
					sink.start();
					sink.write(first);
					first = undefined;
					sink.write(bytes);
				} else {
					first = new Uint8Array(bytes);
				}
			}
		} catch (error) {
			if (!stopped) {
				stopSource(error);
			}

			throw error;
		}
	};

	const streamed = (): Request => {
		if (buffering) {
			throw new TypeError('Body is disturbed or locked');
		}

		if (bounded) {
			return bounded;
		}

		const stream = new ReadableStream<Uint8Array>(
			{
				start(controller) {
					streamController = controller;

					if (stopped) {
						controller.error(closedReason);
					}
				},
				async pull(controller) {
					try {
						reader ??= openReader();
						const chunk = await reader.read();

						if (stopped) {
							return;
						}

						if (chunk.done) {
							controller.close();
							stopSource(undefined, false);

							return;
						}

						controller.enqueue(count(chunk.value));
					} catch (error) {
						if (!stopped) {
							controller.error(error);
							stopSource(error);
						}
					}
				},
				cancel: stopSource,
			},
			{ highWaterMark: 0 },
		);

		bounded = new Request(request, { body: stream, signal });
		branches = new Set([bounded]);

		return bounded;
	};

	const decorateClone = (clone: Request): Request => {
		for (const field of ['params', 'cookies'] as const) {
			if (field in request) {
				Object.defineProperty(clone, field, { value: Reflect.get(request, field) });
			}
		}

		const nativeClone = clone.clone.bind(clone);

		Object.defineProperty(clone, 'clone', {
			value: () => decorateClone(nativeClone()),
		});
		guards.set(clone, state);
		branches?.add(clone);

		return clone;
	};

	// A prior body or clone access commits the request to the streaming
	// path, including any tee already created by the native clone operation.
	Object.defineProperties(request, {
		body: { configurable: true, get: () => (buffering ? body : streamed().body) },
		bodyUsed: { configurable: true, get: () => buffering || (bounded?.bodyUsed ?? false) },
		clone: { configurable: true, value: () => decorateClone(streamed().clone()) },
		json: {
			configurable: true,
			value: async () => (bounded ? bounded.json() : new Response(await buffer()).json()),
		},
		arrayBuffer: { configurable: true, value: () => (bounded ? bounded.arrayBuffer() : buffer()) },
		text: { configurable: true, value: async () => streamed().text() },
		bytes: { configurable: true, value: async () => streamed().bytes() },
		blob: { configurable: true, value: async () => streamed().blob() },
		formData: { configurable: true, value: async () => streamed().formData() },
		textStream: { configurable: true, value: () => streamed().textStream() },
	});
	guards.set(request, state);

	if (signal.aborted) {
		onAbort();
	} else {
		signal.addEventListener('abort', onAbort, { once: true });
	}

	return state;
}

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/** The typed request-body variables the framework reads, with the defaults it applies. */
const bodySizeEnvSchema = defineEnvSchema({
	MAX_REQUEST_BODY_BYTES: { integer: true, minimum: 1, default: String(DEFAULT_MAX_BODY_BYTES) },
});

function resolveMaxBodyBytes(value?: string): number {
	return resolveEnv(bodySizeEnvSchema, { MAX_REQUEST_BODY_BYTES: value }).MAX_REQUEST_BODY_BYTES;
}

function createBodySizeLimitMiddleware(
	maxBytes = resolveMaxBodyBytes(),
	onRejected: (request: Request, response: Response) => Response | Promise<Response> = (
		_request,
		response,
	) => response,
) {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
		throw new RangeError('Body limit must be a positive safe integer.');
	}

	return async <Result extends Response | undefined>(
		request: Request,
		next: () => Promise<Result>,
	): Promise<Response | Result> => {
		const tooLarge = () => {
			const error = new PayloadTooLargeError(`Request body exceeds the ${maxBytes} byte limit.`);

			return onRejected(request, errorResponse(error));
		};

		const existing = guards.get(request);

		const body = existing ? null : request.body;

		const length = Number(request.headers.get('content-length'));

		if (Number.isFinite(length) && length > maxBytes) {
			if (!existing) {
				releaseBody(body);
			}

			return tooLarge();
		}

		const state = existing ?? (body ? guardBody(request, body, maxBytes) : undefined);

		if (state) {
			state.maxBytes = Math.min(state.maxBytes, maxBytes);
			state.exceeded ||= state.consumed > state.maxBytes;
		}

		let retainedBody: ReadableStream | null | undefined;

		try {
			const response = await next();

			if (state?.exceeded && response?.status !== 413) {
				releaseBody(response?.body ?? null);

				return tooLarge();
			}

			// A handler may explicitly pass its bounded stream through as the response body.
			if (state?.streaming && response?.body && response.body === request.body) {
				retainedBody = response.body;
			}

			return response;
		} catch (error) {
			if (state?.exceeded || error instanceof PayloadTooLargeError) {
				return tooLarge();
			}

			throw error;
		} finally {
			if (!existing) {
				state?.dispose(undefined, retainedBody);
			}
		}
	};
}

export { bodySizeEnvSchema, createBodySizeLimitMiddleware, resolveMaxBodyBytes };
