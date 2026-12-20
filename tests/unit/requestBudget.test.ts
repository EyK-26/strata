import { expect, test } from 'bun:test';

import { type RequestMeta, runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';

import { createRequestBudgets, runWithRequestBudget } from '../../src/bootstrap/web/requestBudget';

test('request deadlines disable native idle timeouts only beyond the native time range', () => {
	expect(createRequestBudgets({ deadlineMs: 254_000 }).resolve().idleTimeoutSeconds).toBe(255);
	expect(createRequestBudgets({ deadlineMs: 254_001 }).resolve().idleTimeoutSeconds).toBe(0);
});

test('an already-aborted request records a disconnect and cancels its body without dispatching', async () => {
	const reason = new DOMException('Client disconnected', 'AbortError');

	const cancellations: unknown[] = [];

	const failure = new Error('fixture cancellation failed');

	const request = new Request('http://app.test/form', {
		method: 'POST',
		signal: AbortSignal.abort(reason),
		body: new ReadableStream<Uint8Array>(
			{
				cancel(reason) {
					cancellations.push(reason);

					return Promise.reject(failure);
				},
			},
			{ highWaterMark: 0 },
		),
	});

	const transport: NonNullable<RequestMeta['transport']> = {};

	const response = await runWithRequestMeta({ ipAddress: null, userAgent: null, transport }, () =>
		runWithRequestBudget(request, undefined, createRequestBudgets().resolve(), async () => {
			throw new Error('Already-aborted request reached application work');
		}),
	);

	expect(response.status).toBe(499);
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(response.body).toBeNull();
	expect(transport.status).toBe(499);
	expect(cancellations).toEqual([reason]);
});

test('a disconnect cancels a late response stream even when its cancellation rejects', async () => {
	const peer = new AbortController();

	const reason = new DOMException('Client disconnected', 'AbortError');

	const failure = new Error('fixture cancellation failed');

	const request = new Request('http://app.test/form', { signal: peer.signal });

	const started = Promise.withResolvers<void>();

	const pending = Promise.withResolvers<Response>();

	const cancelled = Promise.withResolvers<unknown>();

	const dispatched = runWithRequestBudget(
		request,
		undefined,
		createRequestBudgets({ deadlineMs: false }).resolve(),
		() => {
			started.resolve();

			return pending.promise;
		},
	);

	await started.promise;
	peer.abort(reason);
	const response = await dispatched;

	expect(response.status).toBe(499);
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(response.body).toBeNull();
	pending.resolve(
		new Response(
			new ReadableStream<Uint8Array>({
				cancel(reason) {
					cancelled.resolve(reason);

					return Promise.reject(failure);
				},
			}),
		),
	);
	expect(await cancelled.promise).toBe(reason);
});

test('an HTML deadline response uses the kernel page without waiting for the application view', async () => {
	const request = new Request('http://app.test/form', { headers: { accept: 'text/html' } });

	let renders = 0;

	const response = await runWithRequestMeta(
		{
			ipAddress: null,
			userAgent: null,
			viewsEnabled: true,
			async webErrorView() {
				renders++;

				return '<h1>Application view</h1>';
			},
		},
		() => createRequestBudgets().resolve().deadlineResponse(request),
	);

	expect(response.status).toBe(504);
	expect(response.headers.get('cache-control')).toBe('no-store');
	expect(response.headers.get('content-type')).toContain('text/html');
	expect(await response.text()).toContain('Request deadline exceeded.');
	expect(renders).toBe(0);
});

test('a deadline settles once and cancels late output with the original timeout reason', async () => {
	const peer = new AbortController();

	const request = new Request('http://app.test/api/work', { signal: peer.signal });

	const transport: NonNullable<RequestMeta['transport']> = {};

	const pending = Promise.withResolvers<Response>();

	const cancelled = Promise.withResolvers<unknown>();

	const response = await runWithRequestMeta({ ipAddress: null, userAgent: null, transport }, () =>
		runWithRequestBudget(
			request,
			undefined,
			createRequestBudgets({ deadlineMs: 5 }).resolve(),
			() => pending.promise,
		),
	);

	expect(response.status).toBe(504);
	expect(request.signal.reason.name).toBe('TimeoutError');
	peer.abort();
	expect(transport.status).toBe(504);
	pending.resolve(
		new Response(new ReadableStream({ cancel: (reason) => cancelled.resolve(reason) })),
	);
	expect(await cancelled.promise).toBe(request.signal.reason);
});
