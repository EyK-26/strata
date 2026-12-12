import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';
import { PayloadTooLargeError } from '@getstrata/core/errors/http';
import { errorResponse } from '@getstrata/core/http/response';

type BodyGuard = { maxBytes: number; exceeded: boolean };

const guards = new WeakMap<Request, BodyGuard>();

// Keep the native Request identity (requestIP/timeout/upgrade) and route metadata.
// Only consumption delegates to a bounded stream; nothing buffers the whole body.
function guardBody(request: Request, maxBytes: number): BodyGuard {
	const existing = guards.get(request);

	if (existing && existing.maxBytes <= maxBytes) {
		return existing;
	}

	const state = { maxBytes, exceeded: false };

	const body = request.body;

	if (!body) {
		return state;
	}

	let consumed = 0;

	const stream = body.pipeThrough(
		new TransformStream<Uint8Array | string, Uint8Array>({
			transform(chunk, controller) {
				const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;

				consumed += bytes.byteLength;

				if (consumed > maxBytes) {
					state.exceeded = true;
					throw new PayloadTooLargeError(`Request body exceeds the ${maxBytes} byte limit.`);
				}

				controller.enqueue(bytes);
			},
		}),
		{ signal: request.signal },
	);

	const bounded = new Request(request, { body: stream, signal: request.signal });

	const decorateClone = (clone: Request): Request => {
		for (const field of ['params', 'cookies'] as const) {
			if (field in request) {
				Object.defineProperty(clone, field, { value: Reflect.get(request, field) });
			}
		}

		const nativeClone = (): Request => Reflect.apply(Request.prototype.clone, clone, []) as Request;

		Object.defineProperty(clone, 'clone', {
			value: () => decorateClone(nativeClone()),
		});
		guards.set(clone, state);

		return clone;
	};

	const descriptors: PropertyDescriptorMap = {
		body: { configurable: true, get: () => bounded.body },
		bodyUsed: { configurable: true, get: () => bounded.bodyUsed },
		clone: {
			configurable: true,
			value: () => decorateClone(Reflect.apply(Request.prototype.clone, bounded, []) as Request),
		},
	};

	for (const method of [
		'text',
		'json',
		'formData',
		'arrayBuffer',
		'blob',
		'bytes',
		'textStream',
	] as const) {
		descriptors[method] = { configurable: true, value: bounded[method].bind(bounded) };
	}

	Object.defineProperties(request, descriptors);
	guards.set(request, state);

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

		const length = Number(request.headers.get('content-length'));

		if (Number.isFinite(length) && length > maxBytes) {
			return tooLarge();
		}

		const state = guardBody(request, maxBytes);

		try {
			const response = await next();

			return state.exceeded && response?.status !== 413 ? tooLarge() : response;
		} catch (error) {
			if (state.exceeded || error instanceof PayloadTooLargeError) {
				return tooLarge();
			}

			throw error;
		}
	};
}

export { bodySizeEnvSchema, createBodySizeLimitMiddleware, resolveMaxBodyBytes };
