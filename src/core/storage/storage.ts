import { mkdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { S3Client } from 'bun';

import { copyApplicationConfig } from '../config/configSnapshot';
import { defineEnvSchema, resolveEnv } from '../config/envSchema';
import { STORAGE_TOKEN } from '../contracts/serviceTokens';
import { assertPathUnderRoot } from '../security/safePath';
import { currentTenantId } from '../tenant/tenantContext';

import { normalizeStorageKey } from './storageKey';

interface StorageOperationOptions {
	/** Native transfers abort in flight; metadata and deletion check before dispatch. */
	readonly signal?: AbortSignal;
}

interface TemporaryUrlOptions extends StorageOperationOptions {
	/** Lifetime in seconds, between 1 and seven days. Defaults to fifteen minutes. */
	readonly expiresIn?: number;
}

/** Missing reads return null; deletion is idempotent. All other failures reject. */
interface Storage {
	put(
		path: string,
		contents: string | Uint8Array,
		options?: StorageOperationOptions,
	): Promise<string>;
	get(path: string, options?: StorageOperationOptions): Promise<Uint8Array | null>;
	delete(path: string, options?: StorageOperationOptions): Promise<void>;
	exists(path: string, options?: StorageOperationOptions): Promise<boolean>;
}

/** Streams are single-use. Late read errors reject reader.read(); cancellation closes the source. */
interface StreamingStorage extends Storage {
	readStream(
		path: string,
		options?: StorageOperationOptions,
	): Promise<ReadableStream<Uint8Array> | null>;
	writeStream(
		path: string,
		contents: ReadableStream<Uint8Array> | Blob,
		options?: StorageOperationOptions,
	): Promise<string>;
}

/** Every driver implements the buffered, metadata and streaming operations. */
interface StorageDriver extends StreamingStorage {}

/** Presigned read URLs: a separate capability, present only on drivers that can sign them. */
interface TemporaryUrlStorage {
	temporaryUrl(path: string, options?: TemporaryUrlOptions): Promise<string>;
}

const STORAGE_DRIVER_OPERATIONS = [
	'put',
	'get',
	'delete',
	'exists',
	'readStream',
	'writeStream',
] as const;

/** Reject an incomplete custom driver when it is supplied, not on its first missing call. */
function assertStorageDriver(driver: unknown): asserts driver is StorageDriver {
	if (
		typeof driver !== 'object' ||
		driver === null ||
		STORAGE_DRIVER_OPERATIONS.some(
			(operation) => typeof Reflect.get(driver, operation) !== 'function',
		)
	) {
		throw new TypeError(
			'Storage requires put, get, delete, exists, readStream, and writeStream capabilities.',
		);
	}
}

function isStreamingStorage(storage: Storage): storage is StreamingStorage {
	return (
		'readStream' in storage &&
		typeof storage.readStream === 'function' &&
		'writeStream' in storage &&
		typeof storage.writeStream === 'function'
	);
}

function signsTemporaryUrls<T extends object>(storage: T): storage is T & TemporaryUrlStorage {
	return 'temporaryUrl' in storage && typeof storage.temporaryUrl === 'function';
}

/** Narrow a consumer port when an operation requires native streaming support. */
function requireStreamingStorage(storage: Storage): StreamingStorage {
	if (!isStreamingStorage(storage)) {
		throw new TypeError('Storage does not support streaming.');
	}

	return storage;
}

/** The presigned URL capability behind a consumer port, or null when its driver cannot sign. */
function temporaryUrlStorage(storage: Storage): TemporaryUrlStorage | null {
	if (storage instanceof StorageManager) {
		return storage.temporaryUrls();
	}

	return signsTemporaryUrls(storage) ? storage : null;
}

/** Cancellation errors the consumer immediately and cancels the native byte source. */
function signalStream(
	source: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): ReadableStream<Uint8Array> {
	if (!signal) {
		return source;
	}

	signal.throwIfAborted();

	const reader = source.getReader();

	let released = false;

	const release = () => {
		if (released) {
			return;
		}

		released = true;
		signal.removeEventListener('abort', abort);
		reader.releaseLock();
	};

	let abort: () => void;

	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				abort = () => {
					controller.error(signal.reason);
					void reader.cancel(signal.reason).then(release, release);
				};
				signal.addEventListener('abort', abort, { once: true });
			},
			async pull(controller) {
				try {
					const next = await reader.read();

					if (next.done) {
						release();
						controller.close();
					} else {
						controller.enqueue(next.value);
					}
				} catch (error) {
					release();
					controller.error(error);
				}
			},
			async cancel(reason) {
				try {
					await reader.cancel(reason);
				} finally {
					release();
				}
			},
		},
		{ highWaterMark: 0 },
	);
}

// Prime one chunk so native missing-object errors retain the buffered API's null result.
async function openStream(
	source: ReadableStream<Uint8Array>,
	missingCode: string,
	options?: StorageOperationOptions,
): Promise<ReadableStream<Uint8Array> | null> {
	const signal = options?.signal;

	const reader = signalStream(source, signal).getReader();

	let first: Awaited<ReturnType<typeof reader.read>> | undefined;

	try {
		first = await reader.read();
		signal?.throwIfAborted();
	} catch (error) {
		reader.releaseLock();
		signal?.throwIfAborted();

		if (hasErrorCode(error, missingCode)) {
			return null;
		}

		throw error;
	}

	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					signal?.throwIfAborted();
					const next = first ?? (await reader.read());

					signal?.throwIfAborted();

					first = undefined;

					if (next.done) {
						reader.releaseLock();
						controller.close();
					} else {
						controller.enqueue(next.value);
					}
				} catch (error) {
					reader.releaseLock();
					controller.error(error);
				}
			},
			async cancel(reason) {
				try {
					await reader.cancel(reason);
				} finally {
					reader.releaseLock();
				}
			},
		},
		{ highWaterMark: 0 },
	);
}

interface S3StorageConfig {
	accessKeyId: string;
	secretAccessKey: string;
	bucket: string;
	region?: string;
	endpoint?: string;
	sessionToken?: string;
}

function hasErrorCode(error: unknown, code: string): boolean {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

class LocalStorageDriver implements StorageDriver {
	private readonly rootDirectory: string;

	constructor(rootDirectory = 'storage') {
		if (
			typeof rootDirectory !== 'string' ||
			!rootDirectory.trim() ||
			rootDirectory.includes('\0')
		) {
			throw new TypeError('Storage rootDirectory must be a nonempty path without null bytes.');
		}

		this.rootDirectory = resolve(rootDirectory);
	}

	private resolvePath(path: string): string {
		return assertPathUnderRoot(this.rootDirectory, normalizeStorageKey(path));
	}

	async put(
		path: string,
		contents: string | Uint8Array,
		options?: StorageOperationOptions,
	): Promise<string> {
		const key = normalizeStorageKey(path);

		options?.signal?.throwIfAborted();
		await this.replace(key, (file) => writeFile(file, contents, { signal: options?.signal }));

		return key;
	}

	async get(path: string, options?: StorageOperationOptions): Promise<Uint8Array | null> {
		const absolutePath = this.resolvePath(path);

		options?.signal?.throwIfAborted();

		try {
			return await readFile(absolutePath, { signal: options?.signal });
		} catch (error) {
			if (hasErrorCode(error, 'ENOENT')) {
				return null;
			}

			throw error;
		}
	}

	async exists(path: string, options?: StorageOperationOptions): Promise<boolean> {
		const absolutePath = this.resolvePath(path);

		options?.signal?.throwIfAborted();

		return Bun.file(absolutePath).exists();
	}

	async readStream(
		path: string,
		options?: StorageOperationOptions,
	): Promise<ReadableStream<Uint8Array> | null> {
		const absolutePath = this.resolvePath(path);

		options?.signal?.throwIfAborted();

		try {
			if (!(await stat(absolutePath)).isFile()) {
				throw new Error('Storage path is not a file.');
			}
		} catch (error) {
			if (hasErrorCode(error, 'ENOENT')) {
				return null;
			}

			throw error;
		}

		return openStream(Bun.file(absolutePath).stream(), 'ENOENT', options);
	}

	async writeStream(
		path: string,
		contents: ReadableStream<Uint8Array> | Blob,
		options?: StorageOperationOptions,
	): Promise<string> {
		const key = normalizeStorageKey(path);

		options?.signal?.throwIfAborted();
		await this.replace(key, async (file) => {
			const source = options?.signal
				? signalStream(contents instanceof Blob ? contents.stream() : contents, options.signal)
				: contents;

			await Bun.write(file, source);
		});

		return key;
	}

	/**
	 * Write beside the object and rename over it, so that a reader sees either the previous
	 * contents or the whole new ones, and a failed write leaves the previous ones.
	 */
	private async replace(key: string, write: (file: string) => Promise<unknown>): Promise<void> {
		const path = this.resolvePath(key);

		await mkdir(dirname(path), { recursive: true });

		// A symbolic link stays one: what it points at is replaced.
		const target = await realpath(path).catch((error: unknown) => {
			if (hasErrorCode(error, 'ENOENT')) {
				return path;
			}

			throw error;
		});

		// Not derived from the object's name, which may already be as long as a name can be.
		const temporary = join(dirname(target), `.${crypto.randomUUID()}.tmp`);

		try {
			await write(temporary);
			await rename(temporary, target);
		} catch (error) {
			await rm(temporary, { force: true });
			throw error;
		}
	}

	async delete(path: string, options?: StorageOperationOptions): Promise<void> {
		const absolutePath = this.resolvePath(path);

		options?.signal?.throwIfAborted();

		try {
			await unlink(absolutePath);
		} catch (error) {
			if (hasErrorCode(error, 'ENOENT')) {
				return;
			}

			throw error;
		}
	}
}

class S3StorageDriver implements StorageDriver, TemporaryUrlStorage {
	constructor(private readonly client: S3Client) {}

	async put(
		path: string,
		contents: string | Uint8Array,
		options?: StorageOperationOptions,
	): Promise<string> {
		const key = normalizeStorageKey(path);

		options?.signal?.throwIfAborted();

		if (options?.signal) {
			const bytes = typeof contents === 'string' ? new TextEncoder().encode(contents) : contents;

			return this.writeStream(
				key,
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(bytes);
						controller.close();
					},
				}),
				options,
			);
		}

		await this.client.write(key, contents);

		return key;
	}

	async get(path: string, options?: StorageOperationOptions): Promise<Uint8Array | null> {
		const key = normalizeStorageKey(path);

		options?.signal?.throwIfAborted();

		try {
			const file = this.client.file(key);

			if (options?.signal) {
				const stream = await openStream(file.stream(), 'NoSuchKey', options);

				return stream === null
					? null
					: new Uint8Array(await Bun.readableStreamToArrayBuffer(stream));
			}

			return new Uint8Array(await file.arrayBuffer());
		} catch (error) {
			options?.signal?.throwIfAborted();

			if (hasErrorCode(error, 'NoSuchKey')) {
				return null;
			}

			throw error;
		}
	}

	async exists(path: string, options?: StorageOperationOptions): Promise<boolean> {
		const key = normalizeStorageKey(path);

		options?.signal?.throwIfAborted();

		return this.client.file(key).exists();
	}

	async temporaryUrl(path: string, options?: TemporaryUrlOptions): Promise<string> {
		const key = normalizeStorageKey(path);

		options?.signal?.throwIfAborted();
		const expiresIn = options?.expiresIn ?? 900;

		if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 604800) {
			throw new TypeError('Temporary storage URLs require a lifetime of 1–604800 seconds.');
		}

		return this.client.file(key).presign({ method: 'GET', expiresIn });
	}

	async readStream(
		path: string,
		options?: StorageOperationOptions,
	): Promise<ReadableStream<Uint8Array> | null> {
		const key = normalizeStorageKey(path);

		options?.signal?.throwIfAborted();

		return openStream(this.client.file(key).stream(), 'NoSuchKey', options);
	}

	async writeStream(
		path: string,
		contents: ReadableStream<Uint8Array> | Blob,
		options?: StorageOperationOptions,
	): Promise<string> {
		const signal = options?.signal;

		const key = normalizeStorageKey(path);

		signal?.throwIfAborted();
		const file = this.client.file(key);

		if (contents instanceof Blob && !signal) {
			await file.write(contents);
		} else {
			const writer = file.writer();

			const source = contents instanceof Blob ? contents.stream() : contents;

			let terminated: Promise<void> | undefined;

			const terminate = (reason: unknown) => {
				terminated ??= (async () => {
					try {
						await writer.end(reason instanceof Error ? reason : new Error(String(reason)));
					} catch {
						// The transfer failure takes precedence over multipart cleanup failures.
					}
				})();

				return terminated;
			};

			const abort = () => {
				void terminate(signal?.reason);
			};

			signal?.addEventListener('abort', abort, { once: true });

			try {
				await source.pipeTo(
					new WritableStream<Uint8Array>({
						async write(chunk) {
							await writer.write(chunk);
						},
						async close() {
							await writer.end();
						},
					}),
					{ signal },
				);
			} catch (error) {
				await terminate(error);
				throw error;
			} finally {
				signal?.removeEventListener('abort', abort);
			}
		}

		return key;
	}

	async delete(path: string, options?: StorageOperationOptions): Promise<void> {
		const key = normalizeStorageKey(path);

		options?.signal?.throwIfAborted();

		try {
			await this.client.unlink(key);
		} catch (error) {
			if (hasErrorCode(error, 'NoSuchKey')) {
				return;
			}

			throw error;
		}
	}
}

class StorageManager implements StreamingStorage {
	private readonly signer: TemporaryUrlStorage | null;

	private readonly workspaceScoped: boolean;
	constructor(
		private readonly driver: StorageDriver,
		options: { workspaceScoped?: boolean } = {},
	) {
		this.workspaceScoped = options.workspaceScoped === true;
		assertStorageDriver(driver);
		this.signer = signsTemporaryUrls(driver)
			? Object.freeze(signerFor(driver, (path) => this.key(path)))
			: null;
	}

	private key(path: string): string {
		const relative = normalizeStorageKey(path);

		if (!this.workspaceScoped) {
			return relative;
		}

		const id = currentTenantId();

		if (!Number.isSafeInteger(id) || id < 1) {
			throw new TypeError('Invalid workspace storage context.');
		}

		return `workspaces/${id}/${relative}`;
	}
	async put(
		path: string,
		contents: string | Uint8Array,
		options?: StorageOperationOptions,
	): Promise<string> {
		const key = this.key(path);

		options?.signal?.throwIfAborted();

		const stored = await this.driver.put(key, contents, options);

		return this.workspaceScoped ? normalizeStorageKey(path) : stored;
	}

	async get(path: string, options?: StorageOperationOptions): Promise<Uint8Array | null> {
		const key = this.key(path);

		options?.signal?.throwIfAborted();

		return this.driver.get(key, options);
	}

	async readStream(
		path: string,
		options?: StorageOperationOptions,
	): Promise<ReadableStream<Uint8Array> | null> {
		const key = this.key(path);

		options?.signal?.throwIfAborted();

		return this.driver.readStream(key, options);
	}

	async writeStream(
		path: string,
		contents: ReadableStream<Uint8Array> | Blob,
		options?: StorageOperationOptions,
	): Promise<string> {
		const key = this.key(path);

		options?.signal?.throwIfAborted();

		const stored = await this.driver.writeStream(key, contents, options);

		return this.workspaceScoped ? normalizeStorageKey(path) : stored;
	}

	async delete(path: string, options?: StorageOperationOptions): Promise<void> {
		const key = this.key(path);

		options?.signal?.throwIfAborted();

		return this.driver.delete(key, options);
	}

	async exists(path: string, options?: StorageOperationOptions): Promise<boolean> {
		const key = this.key(path);

		options?.signal?.throwIfAborted();

		return this.driver.exists(key, options);
	}

	/** The driver's presigned URL capability, or null when the driver cannot sign URLs. */
	temporaryUrls(): TemporaryUrlStorage | null {
		return this.signer;
	}
}

/** Keys and cancellation are checked before the driver signs, as for every manager operation. */
function signerFor(
	driver: TemporaryUrlStorage,
	resolveKey: (path: string) => string,
): TemporaryUrlStorage {
	return {
		async temporaryUrl(path, options) {
			const key = resolveKey(path);

			options?.signal?.throwIfAborted();

			return driver.temporaryUrl(key, options);
		},
	};
}

type StorageConfig =
	| { readonly driver: 'local'; readonly rootDirectory: string }
	| { readonly driver: 's3'; readonly s3: Readonly<S3StorageConfig> };

function snapshotStorageConfig(config: StorageConfig): StorageConfig {
	const snapshot = copyApplicationConfig(config);

	if (snapshot.driver === 'local') {
		if (
			typeof snapshot.rootDirectory !== 'string' ||
			!snapshot.rootDirectory.trim() ||
			snapshot.rootDirectory.includes('\0')
		) {
			throw new TypeError('Storage rootDirectory must be a nonempty path without null bytes.');
		}

		return Object.freeze({ driver: 'local', rootDirectory: resolve(snapshot.rootDirectory) });
	}

	if (snapshot.driver !== 's3') {
		throw new TypeError('Unknown storage driver.');
	}

	return Object.freeze({ driver: 's3', s3: snapshotS3Config(snapshot.s3) });
}

function snapshotS3Config(s3: Readonly<S3StorageConfig>): Readonly<S3StorageConfig> {
	if (
		!s3 ||
		[s3.accessKeyId, s3.secretAccessKey, s3.bucket].some(
			(value) => typeof value !== 'string' || !value.trim(),
		)
	) {
		throw new TypeError('S3 storage requires accessKeyId, secretAccessKey, and bucket.');
	}

	if (
		s3.region !== undefined &&
		(typeof s3.region !== 'string' || !/^[a-z0-9-]+$/i.test(s3.region))
	) {
		throw new TypeError('S3 region must be a nonempty string.');
	}

	if (s3.endpoint !== undefined) {
		const endpoint = new URL(s3.endpoint);

		if (
			!['http:', 'https:'].includes(endpoint.protocol) ||
			endpoint.username ||
			endpoint.password
		) {
			throw new TypeError('S3 endpoint must be an HTTP(S) URL without credentials.');
		}
	}

	if (s3.sessionToken !== undefined && typeof s3.sessionToken !== 'string') {
		throw new TypeError('S3 sessionToken must be a string.');
	}

	const region = s3.region ?? 'us-east-1';

	return Object.freeze({
		...s3,
		region,
		endpoint:
			s3.endpoint ?? `https://s3.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`,
	});
}

/** Configuration adapter: read environment only during assembly. */
function resolveS3Config(
	env: Readonly<Record<string, string | undefined>>,
): Readonly<S3StorageConfig> {
	const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();

	const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();

	const bucket = env.AWS_BUCKET?.trim();

	if (!accessKeyId || !secretAccessKey || !bucket) {
		throw new Error(
			'STORAGE_DRIVER="s3" requires AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, and AWS_BUCKET.',
		);
	}

	return Object.freeze({
		accessKeyId,
		secretAccessKey,
		bucket,
		...(env.AWS_REGION?.trim() ? { region: env.AWS_REGION.trim() } : {}),
		...(env.AWS_ENDPOINT?.trim() ? { endpoint: env.AWS_ENDPOINT.trim() } : {}),
		...(env.AWS_SESSION_TOKEN?.trim() ? { sessionToken: env.AWS_SESSION_TOKEN.trim() } : {}),
	});
}

const STORAGE_DRIVERS = ['local', 's3'] as const;

/** The typed storage variables the framework reads, with the defaults its readers apply. */
const storageEnvSchema = defineEnvSchema({
	STORAGE_DRIVER: { oneOf: STORAGE_DRIVERS, default: 'local' },
});

function resolveStorageConfig(env: Readonly<Record<string, string | undefined>>): StorageConfig {
	if (resolveEnv(storageEnvSchema, env).STORAGE_DRIVER === 's3') {
		return snapshotStorageConfig({ driver: 's3', s3: resolveS3Config(env) });
	}

	return snapshotStorageConfig({ driver: 'local', rootDirectory: env.STORAGE_PATH ?? 'storage' });
}

function createS3Client(config: Readonly<S3StorageConfig>): S3Client {
	return new S3Client(snapshotS3Config(copyApplicationConfig(config)));
}

function createStorageDriver(config: StorageConfig): StorageDriver {
	const snapshot = snapshotStorageConfig(config);

	return snapshot.driver === 's3'
		? new S3StorageDriver(createS3Client(snapshot.s3))
		: new LocalStorageDriver(snapshot.rootDirectory);
}

export type {
	S3StorageConfig,
	Storage,
	StorageConfig,
	StorageDriver,
	StorageOperationOptions,
	StreamingStorage,
	TemporaryUrlOptions,
	TemporaryUrlStorage,
};
export {
	STORAGE_DRIVERS,
	storageEnvSchema,
	assertStorageDriver,
	STORAGE_TOKEN,
	createS3Client,
	createStorageDriver,
	LocalStorageDriver,
	normalizeStorageKey,
	requireStreamingStorage,
	resolveS3Config,
	resolveStorageConfig,
	S3StorageDriver,
	StorageManager,
	snapshotStorageConfig,
	temporaryUrlStorage,
};
