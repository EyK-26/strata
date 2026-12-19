import { describe, expect, test } from 'bun:test';

import { PayloadTooLargeError } from '@getstrata/core/errors/http';
import {
	createBodySizeLimitMiddleware,
	resolveMaxBodyBytes,
} from '@getstrata/core/http/bodySizeLimitMiddleware';
import { composeMiddleware } from '@getstrata/core/http/middleware';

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
				expect(await response.json()).toEqual({ error: 'Request body exceeds the 4 byte limit.' });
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
