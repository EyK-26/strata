import { expect, mock, test } from 'bun:test';

import {
	createS3Client,
	normalizeStorageKey,
	S3StorageDriver,
	StorageManager,
	type StorageOperationOptions,
	type TemporaryUrlOptions,
	type TemporaryUrlStorage,
	temporaryUrlStorage,
} from '#core/storage/storage';

function signer(storage: StorageManager): TemporaryUrlStorage {
	const capability = temporaryUrlStorage(storage);

	if (capability === null) {
		throw new Error('Expected a driver that signs temporary URLs');
	}

	return capability;
}

function recordingStorage() {
	const put = mock(
		async (path: string, _contents: string | Uint8Array, _options?: StorageOperationOptions) =>
			path,
	);

	const get = mock(async (_path: string, _options?: StorageOperationOptions) => null);

	const remove = mock(async (_path: string, _options?: StorageOperationOptions) => {});

	const exists = mock(async (_path: string, _options?: StorageOperationOptions) => true);

	const temporaryUrl = mock(
		async (_path: string, _options?: TemporaryUrlOptions) => 'https://storage.example/file',
	);

	const readStream = mock(async (_path: string, _options?: StorageOperationOptions) => null);

	const writeStream = mock(
		async (
			path: string,
			_contents: ReadableStream<Uint8Array> | Blob,
			_options?: StorageOperationOptions,
		) => path,
	);

	const driver = { put, get, delete: remove, exists, temporaryUrl, readStream, writeStream };

	return { driver, storage: new StorageManager(driver) };
}

test('storage keys normalize identically before a custom adapter sees any operation', async () => {
	const { driver, storage } = recordingStorage();

	const key = ' /workspaces//acme/reports//summary.txt/ ';

	const expected = 'workspaces/acme/reports/summary.txt';

	const options = { signal: new AbortController().signal };

	expect(normalizeStorageKey(key)).toBe(expected);
	await storage.put(key, 'body', options);
	await storage.get(key, options);
	await storage.delete(key, options);
	await storage.exists(key, options);
	await signer(storage).temporaryUrl(key, options);
	await storage.readStream(key, options);
	await storage.writeStream(key, new Blob(['body']), options);
	for (const operation of Object.values(driver)) {
		expect(operation.mock.calls[0]?.[0]).toBe(expected);
		expect(operation.mock.calls[0]?.at(-1)).toBe(options);
	}
});

test('unsafe keys never reach an adapter even after a workspace prefix was supplied', async () => {
	for (const key of [
		'',
		' ',
		'/',
		'.',
		'..',
		'workspaces/acme/../other/key',
		'workspaces/acme/./key',
		'bad\\key',
		'bad\0key',
		'bad\nkey',
		'bad\tkey',
		'bad\u007fkey',
		'bad\u0085key',
		'C:/outside',
	]) {
		const { driver, storage } = recordingStorage();

		for (const operation of [
			() => storage.put(key, 'body'),
			() => storage.get(key),
			() => storage.delete(key),
			() => storage.exists(key),
			() => signer(storage).temporaryUrl(key),
			() => storage.readStream(key),
			() => storage.writeStream(key, new Blob(['body'])),
		]) {
			await expect(operation()).rejects.toThrow(TypeError);
		}

		for (const operation of Object.values(driver)) {
			expect(operation).not.toHaveBeenCalled();
		}
	}
});

test('aborted operations never reach even a custom adapter', async () => {
	const { driver, storage } = recordingStorage();

	const controller = new AbortController();

	const reason = new Error('cancelled');

	controller.abort(reason);
	for (const operation of [
		() => storage.put('safe', 'body', { signal: controller.signal }),
		() => storage.get('safe', { signal: controller.signal }),
		() => storage.delete('safe', { signal: controller.signal }),
		() => storage.exists('safe', { signal: controller.signal }),
		() => signer(storage).temporaryUrl('safe', { signal: controller.signal }),
		() => storage.readStream('safe', { signal: controller.signal }),
		() => storage.writeStream('safe', new Blob(['body']), { signal: controller.signal }),
	]) {
		await expect(operation()).rejects.toBe(reason);
	}

	for (const operation of Object.values(driver)) {
		expect(operation).not.toHaveBeenCalled();
	}
});

test('a driver without temporaryUrl yields a typed absence, never a throwing method', async () => {
	const { driver } = recordingStorage();

	const { temporaryUrl: _unsigned, ...unsigned } = driver;

	const storage = new StorageManager(unsigned);

	expect(storage.temporaryUrls()).toBeNull();
	expect(temporaryUrlStorage(storage)).toBeNull();
	expect('temporaryUrl' in storage).toBe(false);
	expect(await storage.put('/file', 'body')).toBe('file');
});

test('the signing capability is captured once, when the manager is built', () => {
	const { driver, storage } = recordingStorage();

	const capability = storage.temporaryUrls();

	expect(Object.isFrozen(capability)).toBe(true);
	expect(storage.temporaryUrls()).toBe(capability);
	expect(temporaryUrlStorage(storage)).toBe(capability);
	expect(temporaryUrlStorage(driver)).toBe(driver);
});

test('S3 uses native existence and presigning instead of downloading objects', async () => {
	const exists = mock(async () => true);

	const presign = mock((_options: unknown) => 'https://signed.example/object');

	const file = mock((_path: string) => ({ exists, presign }));

	const storage = new StorageManager(new S3StorageDriver({ file } as never));

	expect(await storage.exists('/workspace//report')).toBe(true);
	expect(await signer(storage).temporaryUrl('/workspace//report', { expiresIn: 60 })).toBe(
		'https://signed.example/object',
	);
	expect(file.mock.calls.map(([path]) => path)).toEqual(['workspace/report', 'workspace/report']);
	expect(exists).toHaveBeenCalledTimes(1);
	expect(presign).toHaveBeenCalledWith({ method: 'GET', expiresIn: 60 });
	for (const expiresIn of [0, -1, 604801, Number.NaN, 1.5]) {
		await expect(signer(storage).temporaryUrl('file', { expiresIn })).rejects.toThrow(TypeError);
	}

	const denied = new Error('denied');

	const failing = new S3StorageDriver({
		file: () => ({ exists: () => Promise.reject(denied) }),
	} as never);

	await expect(failing.exists('file')).rejects.toBe(denied);
});

test('aborting a primed S3 reader cancels its native stream and rejects the next read', async () => {
	let cancelled: unknown;

	const controller = new AbortController();

	const reason = new Error('stop transfer');

	const driver = new S3StorageDriver({
		file: () => ({
			stream: () =>
				new ReadableStream<Uint8Array>(
					{
						pull(stream) {
							stream.enqueue(new Uint8Array([1]));
						},
						cancel(value) {
							cancelled = value;
						},
					},
					{ highWaterMark: 0 },
				),
		}),
	} as never);

	const stream = await driver.readStream('file', { signal: controller.signal });

	if (!stream) {
		throw new Error('Expected native stream');
	}

	controller.abort(reason);
	await expect(stream.getReader().read()).rejects.toBe(reason);
	expect(cancelled).toBe(reason);
});

test('native S3 metadata uses HEAD and native temporary URLs are signed without downloading data', async () => {
	const methods: string[] = [];

	let present = true;

	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			methods.push(request.method);

			return new Response(null, { status: present ? 200 : 404 });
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

	try {
		expect(await storage.exists('/workspace//report')).toBe(true);
		present = false;
		expect(await storage.exists('workspace/report')).toBe(false);
		expect(methods).toEqual(['HEAD', 'HEAD']);
		const signed = new URL(
			await signer(storage).temporaryUrl('/workspace//report', { expiresIn: 60 }),
		);

		expect(signed.searchParams.get('X-Amz-Expires')).toBe('60');
		expect(signed.searchParams.get('X-Amz-Signature')).toBeTruthy();
		expect(signed.pathname).toContain('/workspace/report');
		expect(methods).toEqual(['HEAD', 'HEAD']);
	} finally {
		await server.stop(true);
	}
});

test('S3 upload cancellation ends the pending upload and cancels the source', async () => {
	const controller = new AbortController();

	const reason = new Error('stop multipart transfer');

	const writing = Promise.withResolvers<void>();

	let cancelled: unknown;

	const driver = new S3StorageDriver({
		file: () => ({
			async write(data: Response) {
				const reader = (data.body as ReadableStream<Uint8Array>).getReader();

				await reader.read();
				writing.resolve();

				for (;;) {
					await reader.read();
				}
			},
		}),
	} as never);

	const source = new ReadableStream<Uint8Array>(
		{
			pull(stream) {
				stream.enqueue(new Uint8Array([1]));
			},
			cancel(value) {
				cancelled = value;
			},
		},
		{ highWaterMark: 0 },
	);

	const outcome = driver.writeStream('file', source, { signal: controller.signal }).then(
		() => undefined,
		(error: unknown) => error,
	);

	await writing.promise;
	controller.abort(reason);
	expect(await outcome).toBe(reason);
	expect(cancelled).toBe(reason);
});
