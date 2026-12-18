import type {
	LocalStorageDriver,
	S3StorageDriver,
	Storage,
	StorageDriver,
	StorageManager,
	TemporaryUrlStorage,
} from '@getstrata/core/storage/storage';
import { requireStreamingStorage, temporaryUrlStorage } from '@getstrata/core/storage/storage';

/** Compiled only: every storage implementation exposes the same idempotent delete result. */
export function storageContracts(driver: StorageDriver, storage: StorageManager): void {
	const driverResult: Promise<void> = driver.delete('missing');

	const managerResult: Promise<void> = storage.delete('missing');

	// @ts-expect-error Deletion does not report whether the object previously existed.
	const existence: Promise<boolean> = storage.delete('missing');

	void [driverResult, managerResult, existence];
}

/** A handwritten adapter can satisfy application dependencies without manager internals. */
export function consumerStorageContract(storage: Storage): void {
	const adapter: Storage = {
		async get() {
			return null;
		},
		async put(path) {
			return path;
		},
		async delete() {},
		async exists() {
			return false;
		},
	};

	const streaming = requireStreamingStorage(storage);

	const read: Promise<ReadableStream<Uint8Array> | null> = streaming.readStream('object');

	const write: Promise<string> = streaming.writeStream('object', new Blob(['contents']));

	void [adapter, read, write];
}

/** Every driver streams; temporary URLs are a separate capability with a typed absence. */
export function additionalStorageContracts(
	storage: Storage,
	manager: StorageManager,
	local: LocalStorageDriver,
	s3: S3StorageDriver,
): void {
	const options = { signal: new AbortController().signal };

	const read: Promise<Uint8Array | null> = manager.get('file', options);

	const exists: Promise<boolean> = manager.exists('file', options);

	const consumerExists: Promise<boolean> = storage.exists('file', options);

	const signer: TemporaryUrlStorage | null = temporaryUrlStorage(storage);

	const managed: TemporaryUrlStorage | null = manager.temporaryUrls();

	const url: Promise<string> | undefined = signer?.temporaryUrl('file', {
		...options,
		expiresIn: 60,
	});

	const signed: Promise<string> = s3.temporaryUrl('file', { expiresIn: 60 });

	const driver: StorageDriver = local;

	// @ts-expect-error Local storage cannot be asked for a temporary URL.
	void local.temporaryUrl('file');

	// @ts-expect-error The manager exposes signing only through its capability.
	void manager.temporaryUrl('file');

	// @ts-expect-error The consumer port has no temporary URL member.
	void storage.temporaryUrl?.('file');

	// @ts-expect-error A driver must implement streaming and existence checks.
	const buffered: StorageDriver = { put: local.put, get: local.get, delete: local.delete };

	void [read, exists, consumerExists, managed, url, signed, driver, buffered];
}
