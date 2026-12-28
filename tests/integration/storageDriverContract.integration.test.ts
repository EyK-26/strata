import { afterEach, describe, expect, test } from 'bun:test';
import { lstat, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	createS3Client,
	LocalStorageDriver,
	S3StorageDriver,
	StorageManager,
	temporaryUrlStorage,
} from '#core/storage/storage';

import { startFakeS3Server } from '../fixtures/fakeS3Server';

interface DriverCase {
	readonly name: string;
	readonly signsUrls: boolean;
	open(): Promise<{ driver: LocalStorageDriver | S3StorageDriver; close(): Promise<void> }>;
}

/** Every native driver: a new driver joins this list and inherits the whole contract. */
const drivers: readonly DriverCase[] = [
	{
		name: 'local',
		signsUrls: false,
		async open() {
			const directory = await mkdtemp(join(tmpdir(), 'strata-storage-driver-contract-'));

			return {
				driver: new LocalStorageDriver(directory),
				close: () => rm(directory, { recursive: true, force: true }),
			};
		},
	},
	{
		name: 's3',
		signsUrls: true,
		async open() {
			const server = startFakeS3Server();

			return {
				driver: new S3StorageDriver(
					createS3Client({
						accessKeyId: 'fixture',
						secretAccessKey: 'fixture',
						bucket: server.bucket,
						region: 'us-east-1',
						endpoint: server.endpoint,
					}),
				),
				close: () => server.stop(),
			};
		},
	},
];

test('a failed local write keeps the previous object and leaves no temporary file', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'strata-storage-driver-contract-'));

	try {
		const driver = new LocalStorageDriver(directory);

		const longest = 'n'.repeat(255);

		await driver.put(longest, 'first');
		await driver.writeStream(longest, new Blob(['second']));
		expect(text(await driver.get(longest))).toBe('second');

		await driver.put('target.txt', 'linked');
		await symlink(join(directory, 'target.txt'), join(directory, 'link.txt'));
		await driver.put('link.txt', 'through the link');
		expect(text(await driver.get('target.txt'))).toBe('through the link');
		expect((await lstat(join(directory, 'link.txt'))).isSymbolicLink()).toBe(true);

		const failure = new Error('the source failed');

		let chunks = 0;

		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (chunks++ < 3) {
					controller.enqueue(new TextEncoder().encode('part '));
				} else {
					controller.error(failure);
				}
			},
		});

		await expect(driver.writeStream('target.txt', source)).rejects.toBe(failure);
		expect(text(await driver.get('target.txt'))).toBe('through the link');
		expect((await readdir(directory)).sort()).toEqual(['link.txt', longest, 'target.txt'].sort());

		// A link that leads nowhere but to itself is refused, and stays as it is.
		await symlink('loop', join(directory, 'loop'));
		await expect(driver.put('loop', 'never')).rejects.toMatchObject({ code: 'ELOOP' });
		expect((await lstat(join(directory, 'loop'))).isSymbolicLink()).toBe(true);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

const text = (bytes: Uint8Array | null) =>
	bytes === null ? null : new TextDecoder().decode(bytes);

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<string | null> {
	return stream === null ? null : Bun.readableStreamToText(stream);
}

for (const driverCase of drivers) {
	describe(`storage driver contract: ${driverCase.name}`, () => {
		let close: (() => Promise<void>) | undefined;

		afterEach(async () => {
			await close?.();
			close = undefined;
		});

		async function open() {
			const opened = await driverCase.open();

			close = opened.close;

			return { driver: opened.driver, storage: new StorageManager(opened.driver) };
		}

		test('buffered writes return the canonical key and read back the latest bytes', async () => {
			const { driver, storage } = await open();

			expect(await storage.put('/tenant//report.txt/', 'first')).toBe('tenant/report.txt');
			expect(await driver.put('tenant/report.txt', new TextEncoder().encode('second'))).toBe(
				'tenant/report.txt',
			);
			expect(text(await storage.get('tenant/report.txt'))).toBe('second');
			expect(text(await driver.get('/tenant/report.txt'))).toBe('second');
		});

		test('missing objects read as null, report absence, and delete idempotently', async () => {
			const { driver, storage } = await open();

			for (const store of [driver, storage]) {
				expect(await store.get('tenant/missing.txt')).toBeNull();
				expect(await store.readStream('tenant/missing.txt')).toBeNull();
				expect(await store.exists('tenant/missing.txt')).toBe(false);
				expect(await store.delete('tenant/missing.txt')).toBeUndefined();
				expect(await store.delete('tenant/missing.txt')).toBeUndefined();
			}
		});

		test('existence follows writes and deletion', async () => {
			const { driver, storage } = await open();

			await storage.put('tenant/present.txt', 'body');
			expect(await storage.exists('/tenant//present.txt')).toBe(true);
			expect(await driver.exists('tenant/present.txt')).toBe(true);
			await storage.delete('tenant/present.txt');
			expect(await storage.exists('tenant/present.txt')).toBe(false);
			expect(await storage.get('tenant/present.txt')).toBeNull();
		});

		test('stream writes accept a Blob or a byte stream and stream reads return the bytes', async () => {
			const { driver, storage } = await open();

			expect(await storage.writeStream('tenant//blob.txt', new Blob(['from blob']))).toBe(
				'tenant/blob.txt',
			);
			expect(
				await driver.writeStream(
					'tenant/stream.txt',
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode('from '));
							controller.enqueue(new TextEncoder().encode('stream'));
							controller.close();
						},
					}),
				),
			).toBe('tenant/stream.txt');
			expect(await readAll(await storage.readStream('/tenant/blob.txt'))).toBe('from blob');
			expect(await readAll(await driver.readStream('tenant/stream.txt'))).toBe('from stream');
			expect(text(await storage.get('tenant/stream.txt'))).toBe('from stream');
		});

		for (const [size, chunk] of [
			['small', 5],
			['larger than one part', 3 * 1024 * 1024],
		] as const) {
			test(`a ${size} stream whose source fails stores nothing`, async () => {
				const { driver, storage } = await open();

				await storage.put('tenant/kept.txt', 'original');
				const failure = new Error('the source failed');

				const failing = () => {
					let chunks = 0;

					return new ReadableStream<Uint8Array>({
						pull(controller) {
							if (chunks++ < 3) {
								controller.enqueue(new Uint8Array(chunk));
							} else {
								controller.error(failure);
							}
						},
					});
				};

				for (const key of ['tenant/new.txt', 'tenant/kept.txt']) {
					await expect(driver.writeStream(key, failing())).rejects.toBe(failure);
					await expect(
						driver.writeStream(key, failing(), { signal: new AbortController().signal }),
					).rejects.toBe(failure);
				}

				expect(await storage.exists('tenant/new.txt')).toBe(false);
				expect(text(await storage.get('tenant/kept.txt'))).toBe('original');
			});
		}

		test('an aborted signal rejects every operation before it changes stored bytes', async () => {
			const { driver, storage } = await open();

			await storage.put('tenant/kept.txt', 'original');
			const controller = new AbortController();

			const reason = new Error('already cancelled');

			controller.abort(reason);
			const options = { signal: controller.signal };

			for (const store of [driver, storage]) {
				for (const operation of [
					() => store.put('tenant/kept.txt', 'replacement', options),
					() => store.get('tenant/kept.txt', options),
					() => store.exists('tenant/kept.txt', options),
					() => store.readStream('tenant/kept.txt', options),
					() => store.writeStream('tenant/kept.txt', new Blob(['replacement']), options),
					() => store.delete('tenant/kept.txt', options),
				]) {
					await expect(operation()).rejects.toBe(reason);
				}
			}

			expect(text(await storage.get('tenant/kept.txt'))).toBe('original');
		});

		test('temporary URLs are offered only by drivers that sign them, as a typed absence otherwise', async () => {
			const { driver, storage } = await open();

			const signer = storage.temporaryUrls();

			expect(temporaryUrlStorage(storage)).toBe(signer);
			expect(signer === null).toBe(!driverCase.signsUrls);
			expect(temporaryUrlStorage(driver) === null).toBe(!driverCase.signsUrls);

			if (signer !== null) {
				const url = new URL(await signer.temporaryUrl('/tenant//report.txt', { expiresIn: 60 }));

				expect(url.pathname).toEndWith('/tenant/report.txt');
				expect(url.searchParams.get('X-Amz-Expires')).toBe('60');
			}
		});
	});
}
