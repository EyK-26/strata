import { describe, expect, spyOn, test } from 'bun:test';
import { ok } from 'node:assert/strict';

import { PayloadTooLargeError } from '#core/errors/http';
import {
	createBodyLimit,
	createBodySizeLimitMiddleware,
	receiveBody,
	resolveMaxBodyBytes,
} from '#core/http/bodySizeLimitMiddleware';
import { composeMiddleware } from '#core/http/middleware';

import { restoreEnvVar } from '../helpers/restoreEnv';

describe('bodySizeLimitMiddleware', () => {
	test('rejects requests above the configured limit', async () => {
		const middleware = createBodySizeLimitMiddleware(1024);

		const request = new Request('http://example.test/projects', {
			method: 'POST',
			headers: { 'content-length': '2048' },
		});

		const response = await middleware(request, async () => new Response('ok'));

		expect(response.status).toBe(new PayloadTooLargeError().status);
	});

	test('allows requests within the configured limit', async () => {
		const middleware = createBodySizeLimitMiddleware(1024);

		const request = new Request('http://example.test/projects', {
			method: 'POST',
			headers: { 'content-length': '512' },
		});

		const response = await middleware(request, async () => new Response('ok'));

		expect(response.status).toBe(200);
	});
	for (const method of ['text', 'json', 'arrayBuffer', 'bytes', 'blob'] as const) {
		test(`${method} rejects missing and deceptive content lengths`, async () => {
			for (const length of [undefined, '1', 'garbage']) {
				const request = new Request('http://example.test', {
					method: 'POST',
					headers: length ? { 'content-length': length } : {},
					body: JSON.stringify({ value: 'x'.repeat(64) }),
				});

				const response = await composeMiddleware(createBodySizeLimitMiddleware(8))(
					async (request) => {
						await request[method]();

						return new Response('accepted');
					},
				)(request);

				expect(response.status).toBe(413);
			}
		});
	}

	test('counts UTF-8 bytes and allows an exact-limit body', async () => {
		for (const [body, status] of [
			['éé', 200],
			['ééé', 413],
		] as const) {
			const request = new Request('http://example.test', { method: 'POST', body });

			const response = await composeMiddleware(createBodySizeLimitMiddleware(4))(
				async (request) => new Response(await request.text()),
			)(request);

			expect(response.status).toBe(status);
		}
	});

	test('preserves streaming, backpressure, cancellation and bodyUsed', async () => {
		let cancel = false;

		let received!: () => void;

		let release!: () => void;

		const first = new Promise<void>((resolve) => {
			received = resolve;
		});

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		let reads = 0;

		const request = new Request('http://example.test', {
			method: 'POST',
			body: new ReadableStream<Uint8Array>({
				async pull(controller) {
					if (reads++ === 0) {
						controller.enqueue(new TextEncoder().encode('first'));
					} else {
						await gate;
						controller.enqueue(new TextEncoder().encode('next'));
					}
				},
				cancel() {
					cancel = true;
				},
			}),
		});

		const pending = composeMiddleware(createBodySizeLimitMiddleware(16))(async (request) => {
			expect(request.bodyUsed).toBe(false);
			const reader = request.body?.getReader();

			if (!reader) {
				throw new Error('Missing body');
			}

			expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
			expect(request.bodyUsed).toBe(true);
			received();
			const cancelling = reader.cancel();

			release();
			await cancelling;

			return new Response('streamed');
		})(request);

		await first;
		release();
		expect(await (await pending).text()).toBe('streamed');
		expect(cancel).toBe(true);
	});

	test('direct reader and textStream cannot bypass the guard', async () => {
		for (const method of ['body', 'textStream'] as const) {
			const request = new Request('http://example.test', { method: 'POST', body: 'oversized' });

			const response = await composeMiddleware(createBodySizeLimitMiddleware(4))(
				async (request) => {
					const reader =
						method === 'body' ? request.body?.getReader() : request.textStream().getReader();

					if (!reader) {
						throw new Error('Missing body');
					}

					while (!(await reader.read()).done) {}

					return new Response('accepted');
				},
			)(request);

			expect(response.status).toBe(413);
		}
	});

	test('releases the source on early responses and failures, including a locked partial reader', async () => {
		for (const outcome of ['declared limit', 'unused', 'partial', 'clone', 'failure'] as const) {
			const failure = new Error('handler failed');

			let cancellations = 0;

			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						controller.enqueue(new Uint8Array([1]));
					},
					cancel() {
						cancellations++;

						return new Promise<void>(() => {});
					},
				},
				{ highWaterMark: 0 },
			);

			const request = new Request('http://example.test', {
				method: 'POST',
				body,
				headers: outcome === 'declared limit' ? { 'content-length': '17' } : undefined,
			});

			const response = composeMiddleware(createBodySizeLimitMiddleware(16))(async (request) => {
				if (outcome === 'declared limit') {
					throw new Error('handler ran after admission failed');
				}

				if (outcome === 'partial' || outcome === 'clone') {
					const branch = outcome === 'clone' ? request.clone() : request;

					expect(await branch.body?.getReader().read()).toEqual({
						value: new Uint8Array([1]),
						done: false,
					});
				}

				if (outcome === 'failure') {
					throw failure;
				}

				return new Response(null, { status: 403 });
			})(request);

			if (outcome === 'failure') {
				await expect(response).rejects.toBe(failure);
			} else {
				expect((await response).status).toBe(outcome === 'declared limit' ? 413 : 403);
			}

			expect(cancellations).toBe(1);
			expect(body.locked).toBe(false);
		}
	});

	test('aborting the request releases a pending reader before the handler returns', async () => {
		const aborter = new AbortController();

		const reason = new DOMException('Client disconnected', 'AbortError');

		const cancellations: unknown[] = [];

		const pulling = Promise.withResolvers<void>();

		const body = new ReadableStream<Uint8Array>(
			{
				pull() {
					pulling.resolve();
				},
				cancel(reason) {
					cancellations.push(reason);
				},
			},
			{ highWaterMark: 0 },
		);

		const request = new Request('http://example.test', {
			method: 'POST',
			body,
			signal: aborter.signal,
		});

		await composeMiddleware(createBodySizeLimitMiddleware(16))(async (request) => {
			const reading = request.body?.getReader().read();

			await pulling.promise;
			aborter.abort(reason);
			await expect(reading).rejects.toBe(reason);
			expect(cancellations).toEqual([reason]);
			expect(body.locked).toBe(false);

			return new Response(null, { status: 204 });
		})(request);
	});

	test('releases the reader on a source error and keeps the original failure', async () => {
		const failure = new Error('fixture source failed');

		const body = new ReadableStream<Uint8Array>(
			{
				pull() {
					throw failure;
				},
			},
			{ highWaterMark: 0 },
		);

		const request = new Request('http://example.test', { method: 'POST', body });

		const response = createBodySizeLimitMiddleware(16)(
			request,
			async () => new Response(await request.text()),
		);

		await expect(response).rejects.toBe(failure);
		expect(body.locked).toBe(false);
	});

	test('an already-aborted request releases the source without reading it', async () => {
		const reason = new DOMException('Client disconnected', 'AbortError');

		const cancellations: unknown[] = [];

		const body = new ReadableStream<Uint8Array>(
			{
				pull() {
					throw new Error('aborted body was read');
				},
				cancel(reason) {
					cancellations.push(reason);
				},
			},
			{ highWaterMark: 0 },
		);

		const request = new Request('http://example.test', {
			method: 'POST',
			body,
			signal: AbortSignal.abort(reason),
		});

		const response = await createBodySizeLimitMiddleware(16)(request, async () => {
			const reader = request.body?.getReader();

			expect(reader).toBeDefined();
			await expect(reader?.read()).rejects.toBe(reason);
			reader?.releaseLock();

			return new Response(null, { status: 204 });
		});

		expect(response.status).toBe(204);
		expect(cancellations).toEqual([reason]);
		expect(body.locked).toBe(false);
	});

	test.each([200, 413])(
		'an oversized body ends in 413 when the handler returns %i',
		async (status) => {
			const request = new Request('http://example.test', { method: 'POST', body: '12345' });

			let cancellations = 0;

			const handlerResponse = new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('custom response'));
					},
					cancel() {
						cancellations++;
					},
				}),
				{ status },
			);

			const response = await createBodySizeLimitMiddleware(4)(request, async () => {
				await expect(request.text()).rejects.toBeInstanceOf(PayloadTooLargeError);

				return handlerResponse;
			});

			expect(response.status).toBe(413);

			if (status === 413) {
				expect(response).toBe(handlerResponse);
				expect(cancellations).toBe(0);
				await response.body?.cancel();
			} else {
				expect(cancellations).toBe(1);
				expect(await response.json()).toEqual({
					error: 'The request must not be larger than 4 B.',
					code: 'payload_too_large',
				});
			}
		},
	);

	test('a response returning the request stream keeps its bounded source until it is consumed', async () => {
		const request = new Request('http://example.test', { method: 'POST', body: 'echo' });

		const handler = composeMiddleware(createBodySizeLimitMiddleware(16))(
			async (request) => new Response(request.body),
		);

		const response = await handler(request);

		expect(await response.text()).toBe('echo');
	});

	test('strictest nested middleware limit wins and consumed clones cannot be cloned again', async () => {
		const request = new Request('http://example.test', { method: 'POST', body: '12345' });

		const response = await composeMiddleware(
			createBodySizeLimitMiddleware(16),
			createBodySizeLimitMiddleware(4),
			createBodySizeLimitMiddleware(32),
		)(async (request) => new Response(await request.text()))(request);

		expect(response.status).toBe(413);
		const valid = new Request('http://example.test', { method: 'POST', body: '123' });

		await composeMiddleware(createBodySizeLimitMiddleware(4))(async (request) => {
			const clone = request.clone().clone();

			expect(await clone.text()).toBe('123');
			expect(await request.text()).toBe('123');
			expect(() => request.clone()).toThrow();

			return new Response('ok');
		})(valid);
	});

	test('JSON and validator reads count UTF-8 bytes across chunks and lock the native body once', async () => {
		const bytes = new TextEncoder().encode('{"a":"é"}');

		for (const method of ['json', 'arrayBuffer'] as const) {
			for (const max of [bytes.length, bytes.length - 1]) {
				const chunks = [bytes.slice(0, 7), bytes.slice(7)];

				const request = new Request('http://example.test', {
					method: 'POST',
					headers: { 'content-length': '1' },
					body: new ReadableStream({
						pull(controller) {
							const chunk = chunks.shift();

							if (chunk) {
								controller.enqueue(chunk);
							} else {
								controller.close();
							}
						},
					}),
				});

				const response = await composeMiddleware(
					createBodySizeLimitMiddleware(100),
					createBodySizeLimitMiddleware(max),
				)(async (request) => {
					expect(request.bodyUsed).toBe(false);
					const reading = request[method]();

					expect(request.bodyUsed).toBe(true);
					expect(request.body?.locked).toBe(true);
					expect(() => request.clone()).toThrow(TypeError);
					await expect(request.arrayBuffer()).rejects.toBeInstanceOf(TypeError);
					const value = await reading;

					if (method === 'json') {
						expect(value).toEqual({ a: 'é' });
					} else {
						expect(value).toEqual(bytes.buffer);
					}

					return Response.json({ ok: true });
				})(request);

				expect(response.status).toBe(max === bytes.length ? 200 : 413);
			}
		}
	});
	test('bounded reads copy reused chunk storage and handle empty bodies', async () => {
		for (const size of [0, 1, 3]) {
			const scratch = new Uint8Array(1);

			let emitted = 0;

			const request = new Request('http://example.test', {
				method: 'POST',
				body: new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							if (emitted === size) {
								scratch.fill(0);
								controller.close();

								return;
							}

							scratch[0] = ++emitted;
							controller.enqueue(scratch);
						},
					},
					{ highWaterMark: 0 },
				),
			});

			const response = await composeMiddleware(createBodySizeLimitMiddleware(3))(
				async (req) => new Response(await req.arrayBuffer()),
			)(request);

			expect(response.status).toBe(200);
			expect(Array.from(await response.bytes())).toEqual([1, 2, 3].slice(0, size));
		}
	});

	test('a rejected source cancellation cannot replace a body limit failure', async () => {
		for (const length of ['1', '100']) {
			let cancellations = 0;

			const request = new Request('http://example.test', {
				method: 'POST',
				headers: { 'content-length': length },
				body: new ReadableStream({
					pull(controller) {
						controller.enqueue(new Uint8Array(20));
					},
					cancel() {
						cancellations++;

						return Promise.reject(new Error('source closed'));
					},
				}),
			});

			const response = await composeMiddleware(createBodySizeLimitMiddleware(8))(async (req) =>
				Response.json(await req.json()),
			)(request);

			expect(response.status).toBe(413);
			expect(cancellations).toBe(1);
		}
	});

	test('an interrupted buffered read rejects with the disconnect reason and cancels its source once', async () => {
		const client = new AbortController();

		const started = Promise.withResolvers<void>();

		const reasons: unknown[] = [];

		const body = new ReadableStream<Uint8Array>(
			{
				pull() {
					started.resolve();
				},
				cancel(reason) {
					reasons.push(reason);
				},
			},
			{ highWaterMark: 0 },
		);

		const request = new Request('http://example.test', {
			method: 'POST',
			body,
			signal: client.signal,
		});

		await createBodySizeLimitMiddleware(16)(request, async () => {
			const pending = request.json();

			await started.promise;
			const reason = new Error('disconnected');

			client.abort(reason);
			await expect(pending).rejects.toBe(reason);
			expect(reasons).toEqual([reason]);
			expect(body.locked).toBe(false);

			return new Response(null, { status: 204 });
		});
	});
	test('unused request bytes are unavailable after dispatch and invalid JSON stays invalid', async () => {
		const request = new Request('http://example.test', { method: 'POST', body: '{}' });

		await createBodySizeLimitMiddleware(16)(
			request,
			async () => new Response(null, { status: 204 }),
		);
		await expect(request.json()).rejects.toHaveProperty('name', 'AbortError');
		const invalid = new Request('http://example.test', { method: 'POST', body: '{' });

		await createBodySizeLimitMiddleware(16)(invalid, async () => {
			await expect(invalid.json()).rejects.toBeInstanceOf(SyntaxError);

			return new Response(null, { status: 400 });
		});
	});
	test('prior body access and clones keep both JSON readers on the same limited stream', async () => {
		const request = new Request('http://example.test', { method: 'POST', body: '{"ok":true}' });

		await createBodySizeLimitMiddleware(16)(request, async () => {
			const params = { id: 'one' };

			Object.defineProperty(request, 'params', { value: params });
			const copy = request.clone();

			expect(Reflect.get(copy, 'params')).toBe(params);

			expect(await request.json()).toEqual({ ok: true });
			expect(new TextDecoder().decode(await copy.arrayBuffer())).toBe('{"ok":true}');

			return Response.json({});
		});
		const bytes = new Request('http://example.test', { method: 'POST', body: 'ok' });

		await createBodySizeLimitMiddleware(16)(bytes, async () => {
			expect(bytes.body?.locked).toBe(false);
			expect(new TextDecoder().decode(await bytes.arrayBuffer())).toBe('ok');

			return new Response(null, { status: 204 });
		});
	});
	test('form data remains available through the bounded streaming fallback', async () => {
		const req = new Request('http://example.test', {
			method: 'POST',
			body: new URLSearchParams({ name: 'one' }),
		});

		await createBodySizeLimitMiddleware(16)(req, async () => {
			expect((await req.formData()).get('name')).toBe('one');

			return new Response(null, { status: 204 });
		});
	});
	test('invalid limits fail at construction and malformed environment values are rejected', () => {
		for (const limit of [0, -1, NaN, Infinity, 1.5]) {
			expect(() => createBodySizeLimitMiddleware(limit)).toThrow(RangeError);
		}

		const previous = process.env.MAX_REQUEST_BODY_BYTES;

		try {
			process.env.MAX_REQUEST_BODY_BYTES = '8junk';
			expect(() => resolveMaxBodyBytes(process.env.MAX_REQUEST_BODY_BYTES)).toThrow(
				'MAX_REQUEST_BODY_BYTES="8junk": expected an integer >= 1',
			);
			expect(resolveMaxBodyBytes(undefined)).toBe(1_048_576);
			process.env.MAX_REQUEST_BODY_BYTES = '8';
			expect(resolveMaxBodyBytes(process.env.MAX_REQUEST_BODY_BYTES)).toBe(8);
		} finally {
			restoreEnvVar('MAX_REQUEST_BODY_BYTES', previous);
		}
	});
});

test('direct and streamed reads agree on split Unicode, repeated consumption and overflow', async () => {
	const payload = new TextEncoder().encode('{"name":"🎒"}');

	for (const limit of [payload.length, payload.length - 1]) {
		for (const stream of [false, true]) {
			for (const method of ['json', 'arrayBuffer'] as const) {
				const request = new Request('https://example.test/cart', {
					method: 'POST',
					headers: { 'content-length': '1' },
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(payload.slice(0, 11));
							controller.enqueue(payload.slice(11));
							controller.close();
						},
					}),
				});

				const response = await composeMiddleware(createBodySizeLimitMiddleware(limit))(
					async (req) => {
						if (stream) {
							expect(req.body).toBeInstanceOf(ReadableStream);
						}

						const result =
							method === 'json'
								? await req.json()
								: JSON.parse(new TextDecoder().decode(await req.arrayBuffer()));

						expect(req.bodyUsed).toBe(true);
						await expect(req.text()).rejects.toBeInstanceOf(TypeError);

						return Response.json(result);
					},
				)(request);

				if (limit === payload.length) {
					expect(response.status).toBe(200);
					expect(await response.json()).toEqual({ name: '🎒' });
				} else {
					expect(response.status).toBe(413);
					expect(await response.json()).toEqual({
						error: `The request must not be larger than ${limit} B.`,
						code: 'payload_too_large',
					});
				}
			}
		}
	}
});

describe('a body with a server-framed length', () => {
	const post = (body: string | ReadableStream<Uint8Array>, length: number | string) =>
		new Request('http://example.test/projects', {
			method: 'POST',
			headers: { 'content-length': String(length) },
			body,
		});

	const respond = () => new Response('ok');

	/** A body that never arrives, and records whether it was cancelled. */
	function stalled() {
		const cancelled: unknown[] = [];

		const stream = new ReadableStream<Uint8Array>({
			cancel: (reason) => {
				cancelled.push(reason);
			},
		});

		return { stream, cancelled };
	}

	test.each([
		['json', { name: 'Ada' }],
		['text', '{"name":"Ada"}'],
		['bytes', new TextEncoder().encode('{"name":"Ada"}')],
		['arrayBuffer', new TextEncoder().encode('{"name":"Ada"}').buffer],
	] as const)(
		'%s() reads natively, without a reader on the request stream',
		async (method, expected) => {
			const request = post('{"name":"Ada"}', 14);

			const stream = Reflect.get(Request.prototype, 'body', request);

			ok(stream);

			const reader = spyOn(stream, 'getReader');

			let read: unknown;

			await createBodyLimit(64)(
				request,
				async () => {
					read = await request[method]();
					expect(request.bodyUsed).toBe(true);
					expect(request.body?.locked).toBe(true);
					await expect(request[method]()).rejects.toThrow('Body already used');
					expect(() => request.clone()).toThrow('disturbed or locked');

					return respond();
				},
				true,
			);

			expect(read).toEqual(expected);
			expect(reader).not.toHaveBeenCalled();
		},
	);

	test.each([
		['a length the transport did not frame', '1', false],
		['a chunked length', '1', 'chunked'],
		['a repeated length', '1, 1', true],
	] as const)('is counted as it arrives for %s', async (_name, length, framing) => {
		const request = post('x'.repeat(65), length);

		if (framing === 'chunked') {
			request.headers.set('transfer-encoding', 'chunked');
		}

		const response = await createBodyLimit(64)(
			request,
			async () => new Response(await request.arrayBuffer()),
			framing !== false,
		);

		expect(response.status).toBe(413);
	});

	test('still obeys a stricter limit installed before or during the read', async () => {
		const outer = createBodyLimit(64);

		for (const early of [true, false]) {
			const request = post('x'.repeat(32), 32);

			const response = await outer(
				request,
				async () => {
					const pending = early ? undefined : request.arrayBuffer();

					return createBodySizeLimitMiddleware(16)(request, async () => {
						await (pending ?? request.arrayBuffer());

						return respond();
					});
				},
				true,
			);

			expect(response.status).toBe(413);
		}
	});

	test('rejects a pending read when the request is aborted', async () => {
		const controller = new AbortController();

		const request = new Request('http://example.test/projects', {
			method: 'POST',
			headers: { 'content-length': '8' },
			body: stalled().stream,
			signal: controller.signal,
		});

		const reason = new Error('client left');

		await createBodyLimit(64)(
			request,
			async () => {
				const pending = request.json();

				controller.abort(reason);
				await expect(pending).rejects.toBe(reason);
				await expect(request.arrayBuffer()).rejects.toThrow();

				return respond();
			},
			true,
		);
	});

	test('keeps the source failure of a native read', async () => {
		const failure = new Error('connection reset');

		const request = post(new ReadableStream({ pull: (source) => source.error(failure) }), 8);

		await createBodyLimit(64)(
			request,
			async () => {
				await expect(request.arrayBuffer()).rejects.toThrow('connection reset');

				return respond();
			},
			true,
		);
	});

	test('is unavailable after dispatch and an unread one is cancelled', async () => {
		const { stream, cancelled } = stalled();

		const request = post(stream, 8);

		await createBodyLimit(64)(request, async () => respond(), true);

		expect(cancelled).toHaveLength(1);
		await expect(request.arrayBuffer()).rejects.toThrow('Request body is closed.');
	});

	test('over the limit is refused without running the handler and releases its source', async () => {
		const { stream, cancelled } = stalled();

		let ran = false;

		const response = await createBodyLimit(4)(
			post(stream, 8),
			async () => {
				ran = true;

				return respond();
			},
			true,
		);

		expect(response.status).toBe(413);
		expect(ran).toBe(false);
		expect(cancelled).toHaveLength(1);
	});
});

describe('a body received before a handler asks for it', () => {
	/** A body that is sent by hand, so that a test decides when it is complete. */
	function sent(headers: Record<string, string> = {}, signal?: AbortSignal) {
		let source!: ReadableStreamDefaultController<Uint8Array>;

		const cancelled: unknown[] = [];

		const body = new ReadableStream<Uint8Array>({
			start: (controller) => {
				source = controller;
			},
			cancel: (reason) => {
				cancelled.push(reason);
			},
		});

		return {
			request: new Request('http://example.test/', { method: 'POST', headers, body, signal }),
			send: (text: string) => source.enqueue(new TextEncoder().encode(text)),
			end: () => source.close(),
			cancelled,
		};
	}

	const empty = () => new Response(null, { status: 204 });

	for (const framed of [true, false]) {
		const source = framed ? 'framed' : 'counted';

		test.each([
			['json', { name: 'Ada' }],
			['text', '{"name":"Ada"}'],
			['bytes', new TextEncoder().encode('{"name":"Ada"}')],
			['arrayBuffer', new TextEncoder().encode('{"name":"Ada"}').buffer],
		] as const)(`${source}: %s() reads it once`, async (method, expected) => {
			const { request, send, end } = sent({ 'content-length': '14' });

			const answer = createBodyLimit(64)(
				request,
				async () => {
					await receiveBody(request);
					expect(request.bodyUsed).toBe(false);
					// Nothing is left to wait for.
					expect(receiveBody(request) ?? null).toBeNull();
					expect(await request[method]()).toEqual(expected);
					expect(request.bodyUsed).toBe(true);
					await expect(request[method]()).rejects.toThrow(TypeError);

					return empty();
				},
				framed,
			);

			send('{"name"');
			send(':"Ada"}');
			end();
			expect((await answer).status).toBe(204);
		});

		test(`${source}: a clone, a form and a stream read the same bytes`, async () => {
			const form = new FormData();

			form.set('title', 'Report');
			form.set('file', new File(['contents'], 'report.txt', { type: 'text/plain' }));
			const encoded = new Response(form);

			const type = encoded.headers.get('content-type') ?? '';

			const text = await encoded.text();

			const request = new Request('http://example.test/', {
				method: 'POST',
				headers: { 'content-type': type, 'content-length': String(text.length) },
				body: text,
			});

			await createBodyLimit(4_096)(
				request,
				async () => {
					await receiveBody(request);
					const copy = request.clone();

					expect((await copy.formData()).get('title')).toBe('Report');
					const { value } = (await request.clone().body?.getReader().read()) ?? {};

					expect(new TextDecoder().decode(value)).toBe(text);
					const file = (await request.formData()).get('file');

					expect(file instanceof File && [file.name, await file.text()]).toEqual([
						'report.txt',
						'contents',
					]);

					return empty();
				},
				framed,
			);
		});

		test(`${source}: an absent body reads as empty`, async () => {
			const request = new Request('http://example.test/', {
				method: 'POST',
				headers: { 'content-length': '1' },
				body: new ReadableStream({ start: (controller) => controller.close() }),
			});

			await createBodyLimit(64)(
				request,
				async () => {
					await receiveBody(request);
					expect(await request.text()).toBe('');

					return empty();
				},
				framed,
			);
		});

		test(`${source}: a stricter limit refuses it, whichever comes first`, async () => {
			for (const early of [true, false]) {
				const request = new Request('http://example.test/', {
					method: 'POST',
					headers: { 'content-length': '32' },
					body: 'x'.repeat(32),
				});

				const response = await createBodyLimit(64)(
					request,
					async () => {
						const arriving = early ? undefined : receiveBody(request);

						return createBodySizeLimitMiddleware(16)(request, async () => {
							await (arriving ?? receiveBody(request));

							return empty();
						});
					},
					framed,
				);

				expect(response.status).toBe(413);
			}
		});

		test(`${source}: a client that leaves ends the wait with its reason`, async () => {
			const client = new AbortController();

			const { request, send } = sent({ 'content-length': '14' }, client.signal);

			const reason = new Error('client left');

			await createBodyLimit(64)(
				request,
				async () => {
					const arriving = receiveBody(request);

					send('{"name"');
					client.abort(reason);
					await expect(arriving).rejects.toBe(reason);
					await expect(request.text()).rejects.toThrow();

					return empty();
				},
				framed,
			);
		});

		test(`${source}: it is gone once the response is there`, async () => {
			const request = new Request('http://example.test/', {
				method: 'POST',
				headers: { 'content-length': '2' },
				body: 'ok',
			});

			await createBodyLimit(64)(
				request,
				async () => {
					await receiveBody(request);

					return empty();
				},
				framed,
			);
			await expect(request.text()).rejects.toThrow('Request body is closed.');
		});
	}

	test('nothing is awaited for a read, a streamed or an unguarded body', async () => {
		expect(receiveBody(new Request('http://example.test/')) ?? null).toBeNull();
		const read = sent();

		await createBodyLimit(64)(
			read.request,
			async () => {
				const pending = read.request.text();

				expect(receiveBody(read.request) ?? null).toBeNull();
				read.send('ok');
				read.end();
				expect(await pending).toBe('ok');

				return empty();
			},
			false,
		);
		const streamed = sent();

		await createBodyLimit(64)(
			streamed.request,
			async () => {
				expect(streamed.request.body?.locked).toBe(false);
				expect(receiveBody(streamed.request) ?? null).toBeNull();

				return empty();
			},
			false,
		);
		expect(streamed.cancelled).toHaveLength(1);
	});

	const raised = 2_097_152;

	test.each([
		[undefined, raised, true],
		['application/json; charset=utf-8', raised, true],
		['Application/Vnd.Api+JSON', raised, true],
		['application/x-www-form-urlencoded', raised, true],
		['multipart/form-data; boundary=x', raised, true],
		['application/octet-stream', raised, false],
		['text/json', raised, false],
		['image/png', raised, false],
		['application/octet-stream', 1_048_576, true],
	] as const)('content type %s with a limit of %d: %p', async (type, limit, received) => {
		const { request, end } = sent(type === undefined ? {} : { 'content-type': type });

		await createBodyLimit(limit)(
			request,
			async () => {
				const arriving = receiveBody(request);

				expect(arriving !== undefined).toBe(received);
				end();
				await arriving;

				return empty();
			},
			false,
		);
	});
});
