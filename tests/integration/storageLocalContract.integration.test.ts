import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LocalStorageDriver, StorageManager } from '#core/storage/storage';

test('local storage uses the same canonical keys for buffered, streamed and metadata operations', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-storage-contract-'));

	const storage = new StorageManager(new LocalStorageDriver(directory));

	try {
		expect(await storage.exists('workspace/report.txt')).toBe(false);
		expect(await storage.put('/workspace//report.txt/', 'original')).toBe('workspace/report.txt');
		expect(await storage.exists('/workspace//report.txt')).toBe(true);
		expect(await readFile(join(directory, 'workspace/report.txt'), 'utf8')).toBe('original');
		await storage.writeStream('workspace//stream.txt', new Blob(['streamed']));
		const stream = await storage.readStream('/workspace/stream.txt');

		if (!stream) {
			throw new Error('Expected local file stream');
		}

		expect(await Bun.readableStreamToText(stream)).toBe('streamed');
		expect(await storage.exists('workspace/stream.txt')).toBe(true);
		await mkdir(join(directory, 'folder'));
		expect(await storage.exists('folder')).toBe(false);
		expect(storage.temporaryUrls()).toBeNull();

		const controller = new AbortController();

		controller.abort(new Error('already cancelled'));
		const options = { signal: controller.signal };

		await expect(storage.put('workspace/report.txt', 'replacement', options)).rejects.toThrow(
			'already cancelled',
		);
		await expect(storage.delete('workspace/report.txt', options)).rejects.toThrow(
			'already cancelled',
		);
		expect(await readFile(join(directory, 'workspace/report.txt'), 'utf8')).toBe('original');
		await storage.delete('/workspace//report.txt');
		expect(await storage.exists('workspace/report.txt')).toBe(false);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('local streaming cancellation closes the source and rejects the transfer', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-storage-abort-'));

	const storage = new StorageManager(new LocalStorageDriver(directory));

	const controller = new AbortController();

	const reason = new Error('stop local upload');

	let ready!: () => void;

	const started = new Promise<void>((resolve) => {
		ready = resolve;
	});

	let cancelled: unknown;

	let sent = false;

	const source = new ReadableStream<Uint8Array>(
		{
			pull(stream) {
				if (!sent) {
					sent = true;
					stream.enqueue(new Uint8Array(65536));
					ready();

					return;
				}

				return new Promise<void>(() => {});
			},
			cancel(value) {
				cancelled = value;
			},
		},
		{ highWaterMark: 0 },
	);

	const writing = storage.writeStream('workspace/partial.bin', source, {
		signal: controller.signal,
	});

	const outcome = writing.then(
		() => undefined,
		(error: unknown) => error,
	);

	try {
		await Promise.race([
			started,
			outcome.then(() => {
				throw new Error('Transfer ended before reading input.');
			}),
		]);
		controller.abort(reason);
		expect(await outcome).toBe(reason);
		expect(cancelled).toBe(reason);

		await storage.put('workspace/read.txt', 'download');
		const download = new AbortController();

		const stream = await storage.readStream('workspace/read.txt', { signal: download.signal });

		if (!stream) {
			throw new Error('Expected local stream');
		}

		download.abort(reason);
		await expect(stream.getReader().read()).rejects.toBe(reason);
	} finally {
		controller.abort(reason);
		await outcome;
		await rm(directory, { recursive: true, force: true });
	}
});

test('signaled local readers reach EOF and support consumer cancellation independently of abort', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-storage-read-lifecycle-'));

	const storage = new StorageManager(new LocalStorageDriver(directory));

	const contents = new Uint8Array(131073).fill(37);

	try {
		await storage.put('source.bin', contents);
		const complete = new AbortController();

		const stream = await storage.readStream('source.bin', { signal: complete.signal });

		if (!stream) {
			throw new Error('Expected local byte stream');
		}

		expect(new Uint8Array(await Bun.readableStreamToArrayBuffer(stream))).toEqual(contents);
		complete.abort(new Error('after EOF'));
		const cancelled = new AbortController();

		const second = await storage.readStream('source.bin', { signal: cancelled.signal });

		if (!second) {
			throw new Error('Expected cancellable local stream');
		}

		await second.cancel('consumer stopped reading');
		expect(cancelled.signal.aborted).toBe(false);
		await storage.delete('source.bin');
		expect(await storage.exists('source.bin')).toBe(false);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
