import { defineEnvSchema, resolveEnv } from '../config/envSchema';
import { PayloadTooLargeError } from '../errors/http';
import { byteSize, frameworkText } from '../language/language';

import { negotiatedErrorResponse } from './response';

type BodyGuard = {
	maxBytes: number;
	consumed: number;
	exceeded: boolean;
	readonly streaming: boolean;
	receive(): Promise<void> | undefined;
	dispose(reason?: unknown, retainedBody?: ReadableStream | null): void;
};

const guards = new WeakMap<Request, BodyGuard>();

// A source cancellation can be asynchronous. Its completion must not delay an HTTP response.
function releaseBody(body: ReadableStream | null, reason?: unknown): void {
	if (body && !body.locked) {
		void body.cancel(reason).catch(() => undefined);
	}
}

// Read through the prototype: the guard replaces the instance properties, and touching `body`
// makes Bun materialize a stream that a direct read never needs.
function nativeBody(request: Request): ReadableStream<Uint8Array | string> | null {
	return Reflect.get(Request.prototype, 'body', request);
}

/**
 * The length of a body the server framed by `Content-Length`: it delivers no more bytes than
 * that. Absent for chunked, repeated or malformed lengths, which are counted as they arrive.
 */
function framedLength(request: Request): number | undefined {
	const value = request.headers.get('content-length');

	return value !== null &&
		/^[1-9]\d*$/.test(value) &&
		request.method !== 'GET' &&
		request.method !== 'HEAD' &&
		!request.headers.has('transfer-encoding')
		? Number(value)
		: undefined;
}

// Keep the native Request identity (requestIP/timeout/upgrade) and route metadata.
// A zero-sized queue means the wrapper starts reading only when a consumer asks for data.
function guardBody(request: Request, maxBytes: number, declared?: number): BodyGuard {
	const signal = request.signal;

	// Rejects a pending native read when the request is aborted or closed.
	let interrupt: ((reason: unknown) => void) | undefined;

	let branches: Set<Request> | undefined;

	// A framed request without a body reads as empty.
	const openReader = () => {
		const stream: ReadableStream<Uint8Array | string> = nativeBody(request) ?? new Blob().stream();

		return stream.getReader();
	};

	let reader: ReturnType<typeof openReader> | undefined;

	let stopped = false;

	let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

	let bounded: Request | undefined;

	// A body that arrived before anything asked for it. A Blob: a clone and a form's file share its
	// bytes.
	let received: Blob | undefined;

	let buffering = false;

	let closedReason: unknown;

	// Enforce the same cumulative limit before either consumer sees a chunk.
	const count = (bytes: number): void => {
		state.consumed += bytes;

		if (state.consumed > state.maxBytes) {
			state.exceeded = true;
			throw tooLargeError(state.maxBytes);
		}
	};

	const counted = (value: Uint8Array | string): Uint8Array => {
		const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;

		count(bytes.byteLength);

		return bytes;
	};

	const onAbort = () => state.dispose(signal.reason);

	// The wrapper closes or errors before source cleanup starts.
	const stopSource = (reason?: unknown, cancel = true) => {
		stopped = true;
		closedReason = reason;
		signal.removeEventListener('abort', onAbort);

		if (interrupt) {
			// The native read owns the stream; Bun settles it with the connection.
			interrupt(reason);
			interrupt = undefined;
		} else if (reader) {
			if (cancel) {
				void reader.cancel(reason).catch(() => undefined);
			}

			reader.releaseLock();
			reader = undefined;
		} else if (cancel) {
			releaseBody(nativeBody(request), reason);
		}
	};

	const state: BodyGuard = {
		maxBytes,
		consumed: 0,
		exceeded: false,
		get streaming() {
			return bounded !== undefined;
		},
		receive() {
			// Read to its end, closed, or in the hands of a reader.
			if (stopped || buffering || bounded) {
				return;
			}

			return collect().then((body) => {
				received = body;
				buffering = false;
			});
		},
		dispose(reason, retainedBody) {
			// A fully consumed body has nothing to abort. Avoid constructing a
			// DOMException and stack for every successful JSON request.
			if (!received && stopped && (!branches || branches.size <= 1)) {
				branches = undefined;

				return;
			}

			const cause =
				reason === undefined ? new DOMException('Request body is closed.', 'AbortError') : reason;

			if (received) {
				received = undefined;
				closedReason = cause;
			}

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

	// Reads the source without a second Request or a forwarding stream. Lock it
	// synchronously, then copy chunks into a bounded native buffer. Never use a
	// declared length for allocation.
	const collect = async (): Promise<Blob> => {
		// A declared length within the limit is read natively: the server delivers no more.
		if (declared !== undefined && declared <= state.maxBytes) {
			buffering = true;

			try {
				const bytes = await new Promise<Blob>((resolve, reject) => {
					interrupt = reject;
					Request.prototype.blob
						.call(request)
						.then((value) => (stopped ? reject(closedReason) : resolve(value)), reject);
				});

				interrupt = undefined;
				// A stricter limit installed while the bytes arrived still applies.
				count(bytes.size);
				stopped = true;
				signal.removeEventListener('abort', onAbort);

				return bytes;
			} catch (error) {
				if (!stopped) {
					interrupt = undefined;
					stopSource(error, false);
				}

				throw error;
			}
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

					return new Blob(sink ? [sink.end()] : first && [first]);
				}

				const bytes = counted(chunk.value);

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

	/** The whole body, for the one reader that takes it. */
	const take = async (): Promise<Blob> => {
		if (buffering) {
			throw new TypeError('Body already used');
		}

		if (received) {
			const body = received;

			received = undefined;
			buffering = true;

			return body;
		}

		if (stopped) {
			throw closedReason;
		}

		return collect();
	};

	const streamed = (): Request => {
		if (buffering) {
			throw new TypeError('Body is disturbed or locked');
		}

		if (bounded) {
			return bounded;
		}

		if (received) {
			bounded = new Request(request, { body: received, signal });
			branches = new Set([bounded]);
			received = undefined;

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

						controller.enqueue(counted(chunk.value));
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

	// `text()` and `bytes()` share the native read of a framed body, and otherwise stream.
	const direct = () => !bounded && (declared !== undefined || received !== undefined);

	// A prior body or clone access commits the request to the streaming
	// path, including any tee already created by the native clone operation.
	Object.defineProperties(request, {
		body: { configurable: true, get: () => (buffering ? nativeBody(request) : streamed().body) },
		bodyUsed: { configurable: true, get: () => buffering || (bounded?.bodyUsed ?? false) },
		clone: { configurable: true, value: () => decorateClone(streamed().clone()) },
		json: {
			configurable: true,
			value: async () => (bounded ?? (await take())).json(),
		},
		arrayBuffer: {
			configurable: true,
			value: async () => (bounded ?? (await take())).arrayBuffer(),
		},
		text: {
			configurable: true,
			value: async () => (direct() ? await take() : streamed()).text(),
		},
		bytes: {
			configurable: true,
			value: async () => (direct() ? await take() : streamed()).bytes(),
		},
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

const PARSED_TYPE =
	/^\s*(?:application\/(?:[\w.!#$&^+-]+\+)?json|application\/x-www-form-urlencoded|multipart\/form-data)\s*(?:;|$)/i;

/**
 * Take the body into memory within its limit, so that whatever reads it later does not wait for
 * the client. JSON and forms are read whole in any case; another type above the default limit
 * stays a stream for the handler that asks for it. Nothing is returned when nothing is awaited.
 */
function receiveBody(request: Request): Promise<void> | undefined {
	const guard = guards.get(request);

	return guard &&
		(guard.maxBytes <= DEFAULT_MAX_BODY_BYTES ||
			PARSED_TYPE.test(request.headers.get('content-type') ?? 'application/json'))
		? guard.receive()
		: undefined;
}

function tooLargeError(maxBytes: number): PayloadTooLargeError {
	return new PayloadTooLargeError(
		frameworkText('The request must not be larger than :max.', { max: byteSize(maxBytes) }),
	);
}

/**
 * The limit as the transport applies it. `serverFramed` states that a socket delivered the
 * request, so Bun framed the body by its `Content-Length`; a Request built in process can
 * declare any length.
 */
function createBodyLimit(
	maxBytes = resolveMaxBodyBytes(),
	onRejected: (request: Request) => Response | Promise<Response> = (request) =>
		negotiatedErrorResponse(tooLargeError(maxBytes), request),
) {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
		throw new RangeError('Body limit must be a positive safe integer.');
	}

	return async <Result extends Response | undefined>(
		request: Request,
		next: () => Promise<Result>,
		serverFramed: boolean,
	): Promise<Response | Result> => {
		const tooLarge = () => onRejected(request);

		const existing = guards.get(request);

		const declared = !existing && serverFramed === true ? framedLength(request) : undefined;

		const body = existing || declared !== undefined ? null : request.body;

		const length = Number(request.headers.get('content-length'));

		if (Number.isFinite(length) && length > maxBytes) {
			if (!existing) {
				releaseBody(body ?? nativeBody(request));
			}

			return tooLarge();
		}

		const state =
			existing ??
			(body || declared !== undefined ? guardBody(request, maxBytes, declared) : undefined);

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

function createBodySizeLimitMiddleware(
	maxBytes?: number,
	onRejected?: (request: Request) => Response | Promise<Response>,
) {
	const limit = createBodyLimit(maxBytes, onRejected);

	return <Result extends Response | undefined>(
		request: Request,
		next: () => Promise<Result>,
	): Promise<Response | Result> => limit(request, next, false);
}

export {
	bodySizeEnvSchema,
	createBodyLimit,
	createBodySizeLimitMiddleware,
	receiveBody,
	resolveMaxBodyBytes,
};
