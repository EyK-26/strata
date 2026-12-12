import { expect, test } from 'bun:test';

import { createS3Client, S3StorageDriver, StorageManager } from '@getstrata/core/storage/storage';

import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';

function concat(chunks: Uint8Array[]): Uint8Array {
	const output = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));

	let offset = 0;

	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.length;
	}

	return output;
}

test('native S3 signal-aware transfers preserve bytes, missing/error distinctions and pending-read cancellation', async () => {
	const objects = new Map<string, Uint8Array>();

	const uploads = new Map<string, Map<number, Uint8Array>>();

	const blocked = deferred();

	let heldBody: ReadableStreamDefaultController<Uint8Array> | undefined;

	let nextUpload = 0;

	const xml = (body: string, status = 200) =>
		new Response(body, { status, headers: { 'Content-Type': 'application/xml' } });

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);

			const key = url.pathname.split('/').at(-1) ?? '';

			const uploadId = url.searchParams.get('uploadId');

			if (request.method === 'POST' && url.searchParams.has('uploads')) {
				const id = String(++nextUpload);

				uploads.set(id, new Map());

				return xml(
					`<InitiateMultipartUploadResult><Bucket>fixture</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
				);
			}

			if (request.method === 'PUT') {
				const bytes = new Uint8Array(await request.arrayBuffer());

				if (uploadId) {
					uploads.get(uploadId)?.set(Number(url.searchParams.get('partNumber')), bytes);
				} else {
					objects.set(key, bytes);
				}

				return new Response(null, { headers: { ETag: '"fixture-part"' } });
			}

			if (request.method === 'POST' && uploadId) {
				await request.arrayBuffer();
				const parts = [...(uploads.get(uploadId)?.entries() ?? [])].sort(([a], [b]) => a - b);

				objects.set(key, concat(parts.map(([, bytes]) => bytes)));
				uploads.delete(uploadId);

				return xml(
					`<CompleteMultipartUploadResult><Location>${url.origin}${url.pathname}</Location><Bucket>fixture</Bucket><Key>${key}</Key><ETag>"fixture"</ETag></CompleteMultipartUploadResult>`,
				);
			}

			if (request.method === 'DELETE' && uploadId) {
				uploads.delete(uploadId);

				return new Response(null, { status: 204 });
			}

			if (request.method === 'HEAD') {
				return new Response(null, { status: objects.has(key) ? 200 : 404 });
			}

			if (request.method === 'GET') {
				if (key === 'denied') {
					return xml(
						'<Error><Code>AccessDenied</Code><Message>Fixture denied</Message></Error>',
						403,
					);
				}

				if (key === 'blocked') {
					blocked.resolve();

					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								heldBody = controller;
							},
						}),
					);
				}

				const bytes = objects.get(key);

				return bytes
					? new Response(bytes)
					: xml('<Error><Code>NoSuchKey</Code><Message>Fixture missing</Message></Error>', 404);
			}

			return new Response(null, { status: 405 });
		},
	});

	const storage = new StorageManager(
		new S3StorageDriver(
			createS3Client({
				accessKeyId: 'fixture',
				secretAccessKey: 'fixture',
				bucket: 'fixture',
				region: 'us-east-1',
				endpoint: `http://127.0.0.1:${server.port}`,
			}),
		),
	);

	const options = { signal: new AbortController().signal };

	let pending: Promise<Uint8Array | null> | undefined;

	const cancellation = new AbortController();

	const reason = new Error('cancel pending native S3 read');

	try {
		expect(await storage.put('signal-string', 'žluťoučký', options)).toBe('signal-string');
		expect(await storage.put('signal-bytes', new Uint8Array([0, 1, 254, 255]), options)).toBe(
			'signal-bytes',
		);
		await storage.writeStream('signal-blob', new Blob(['blob bytes']), options);
		const stringBytes = await storage.get('signal-string', options);

		expect(new TextDecoder().decode(stringBytes ?? undefined)).toBe('žluťoučký');
		expect(await storage.get('signal-bytes', options)).toEqual(new Uint8Array([0, 1, 254, 255]));
		const blobBytes = await storage.get('signal-blob', options);

		expect(new TextDecoder().decode(blobBytes ?? undefined)).toBe('blob bytes');
		expect(await storage.get('missing', options)).toBeNull();
		await expect(storage.get('denied', options)).rejects.toMatchObject({ code: 'AccessDenied' });

		pending = storage.get('blocked', { signal: cancellation.signal });
		void pending.catch(() => {});
		await bounded(blocked.promise, 'native S3 request');
		cancellation.abort(reason);
		await expect(bounded(pending, 'cancelled S3 read')).rejects.toBe(reason);
	} finally {
		cancellation.abort(reason);
		try {
			heldBody?.close();
		} catch {
			// The native HTTP reader may already have cancelled the response body.
		}
		await server.stop(true);
		await pending?.catch(() => {});
	}
}, 30000);
