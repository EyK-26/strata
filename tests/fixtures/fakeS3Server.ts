/** In-process path-style S3 endpoint: single and multipart writes, reads, HEAD and DELETE. */
export function startFakeS3Server(bucket = 'fixture') {
	const objects = new Map<string, Uint8Array>();

	const uploads = new Map<string, Map<number, Uint8Array>>();

	let nextUpload = 0;

	const xml = (body: string, status = 200) =>
		new Response(body, { status, headers: { 'Content-Type': 'application/xml' } });

	const missing = () =>
		xml('<Error><Code>NoSuchKey</Code><Message>Fixture missing</Message></Error>', 404);

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);

			const key = decodeURIComponent(url.pathname.slice(`/${bucket}/`.length));

			const uploadId = url.searchParams.get('uploadId');

			if (request.method === 'POST' && url.searchParams.has('uploads')) {
				const id = String(++nextUpload);

				uploads.set(id, new Map());

				return xml(
					`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
				);
			}

			if (request.method === 'PUT') {
				const bytes = new Uint8Array(await request.arrayBuffer());

				if (uploadId) {
					uploads.get(uploadId)?.set(Number(url.searchParams.get('partNumber')), bytes);
				} else {
					objects.set(key, bytes);
				}

				return new Response(null, { headers: { ETag: '"fixture"' } });
			}

			if (request.method === 'POST' && uploadId) {
				await request.arrayBuffer();
				const parts = [...(uploads.get(uploadId)?.entries() ?? [])].sort(([a], [b]) => a - b);

				objects.set(key, concat(parts.map(([, bytes]) => bytes)));
				uploads.delete(uploadId);

				return xml(
					`<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><ETag>"fixture"</ETag></CompleteMultipartUploadResult>`,
				);
			}

			if (request.method === 'DELETE') {
				if (uploadId) {
					uploads.delete(uploadId);
				} else {
					objects.delete(key);
				}

				return new Response(null, { status: 204 });
			}

			if (request.method === 'HEAD') {
				return new Response(null, { status: objects.has(key) ? 200 : 404 });
			}

			if (request.method === 'GET') {
				const bytes = objects.get(key);

				return bytes ? new Response(bytes) : missing();
			}

			return new Response(null, { status: 405 });
		},
	});

	return {
		bucket,
		endpoint: `http://127.0.0.1:${server.port}`,
		objects,
		async stop() {
			await server.stop(true);
		},
	};
}

function concat(chunks: Uint8Array[]): Uint8Array {
	const output = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));

	let offset = 0;

	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.length;
	}

	return output;
}
