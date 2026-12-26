import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

import {
	createS3Client,
	createStorageDriver,
	LocalStorageDriver,
	resolveS3Config,
	resolveStorageConfig,
	type S3StorageConfig,
	S3StorageDriver,
	snapshotStorageConfig,
	StorageManager,
} from '#core/storage/storage';

const credentials = { accessKeyId: 'key', secretAccessKey: 'secret', bucket: 'bucket' };

function s3Snapshot(s3: Partial<S3StorageConfig>) {
	return snapshotStorageConfig({ driver: 's3', s3: { ...credentials, ...s3 } });
}

describe('storage configuration', () => {
	test('local driver rejects an empty, blank or null-byte root directory', () => {
		for (const rootDirectory of ['', '   ', 'storage\0evil']) {
			expect(() => new LocalStorageDriver(rootDirectory)).toThrow(
				'Storage rootDirectory must be a nonempty path without null bytes.',
			);
			expect(() => snapshotStorageConfig({ driver: 'local', rootDirectory })).toThrow(
				'Storage rootDirectory must be a nonempty path without null bytes.',
			);
		}
	});

	test('resolveStorageConfig resolves local and s3 drivers and rejects unknown drivers', () => {
		expect(resolveStorageConfig({})).toEqual({
			driver: 'local',
			rootDirectory: resolve('storage'),
		});
		expect(resolveStorageConfig({ STORAGE_DRIVER: 'local', STORAGE_PATH: 'uploads' })).toEqual({
			driver: 'local',
			rootDirectory: resolve('uploads'),
		});
		expect(
			resolveStorageConfig({
				STORAGE_DRIVER: 's3',
				AWS_ACCESS_KEY_ID: 'key',
				AWS_SECRET_ACCESS_KEY: 'secret',
				AWS_BUCKET: 'bucket',
			}),
		).toMatchObject({ driver: 's3', s3: { bucket: 'bucket', region: 'us-east-1' } });
		expect(() => resolveStorageConfig({ STORAGE_DRIVER: 'ftp' })).toThrow(
			'STORAGE_DRIVER="ftp": expected one of local, s3',
		);
		expect(() =>
			snapshotStorageConfig(
				JSON.parse('{"driver":"ftp"}') as { driver: 'local'; rootDirectory: string },
			),
		).toThrow('Unknown storage driver.');
	});

	test('resolveS3Config reads endpoint and session token without a region', () => {
		expect(
			resolveS3Config({
				AWS_ACCESS_KEY_ID: ' key ',
				AWS_SECRET_ACCESS_KEY: 'secret',
				AWS_BUCKET: 'bucket',
				AWS_ENDPOINT: ' http://minio.internal:9000 ',
				AWS_SESSION_TOKEN: 'session',
			}),
		).toEqual({
			...credentials,
			endpoint: 'http://minio.internal:9000',
			sessionToken: 'session',
		});
		expect(() => resolveS3Config({ AWS_ACCESS_KEY_ID: 'key' })).toThrow(
			'STORAGE_DRIVER="s3" requires AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, and AWS_BUCKET.',
		);
	});

	test('s3 snapshots require credentials and a bucket', () => {
		for (const missing of ['accessKeyId', 'secretAccessKey', 'bucket'] as const) {
			expect(() => s3Snapshot({ [missing]: ' ' })).toThrow(
				'S3 storage requires accessKeyId, secretAccessKey, and bucket.',
			);
		}

		expect(() =>
			snapshotStorageConfig(JSON.parse('{"driver":"s3"}') as { driver: 's3'; s3: S3StorageConfig }),
		).toThrow('S3 storage requires accessKeyId, secretAccessKey, and bucket.');
		expect(() => createS3Client({ ...credentials, bucket: '' })).toThrow(
			'S3 storage requires accessKeyId, secretAccessKey, and bucket.',
		);
	});

	test('s3 snapshots validate region, endpoint and session token', () => {
		expect(() => s3Snapshot({ region: 'eu west 1' })).toThrow(
			'S3 region must be a nonempty string.',
		);
		expect(() => s3Snapshot({ endpoint: 'ftp://files.example.test' })).toThrow(
			'S3 endpoint must be an HTTP(S) URL without credentials.',
		);
		expect(() => s3Snapshot({ endpoint: 'https://user:pass@s3.example.test' })).toThrow(
			'S3 endpoint must be an HTTP(S) URL without credentials.',
		);
		expect(() => s3Snapshot({ sessionToken: 42 as unknown as string })).toThrow(
			'S3 sessionToken must be a string.',
		);
		expect(() => createS3Client({ ...credentials, region: 'eu/west' })).toThrow(
			'S3 region must be a nonempty string.',
		);
	});

	test('s3 snapshots default the region, endpoint and an explicit empty session token', () => {
		const snapshot = s3Snapshot({});

		expect(snapshot).toEqual({
			driver: 's3',
			s3: {
				...credentials,
				region: 'us-east-1',
				endpoint: 'https://s3.us-east-1.amazonaws.com',
			},
		});
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(s3Snapshot({ region: 'cn-north-1' })).toMatchObject({
			s3: { endpoint: 'https://s3.cn-north-1.amazonaws.com.cn' },
		});
		expect(createStorageDriver({ driver: 's3', s3: credentials })).toBeInstanceOf(S3StorageDriver);
	});
});

describe('StorageManager over a buffered-only driver', () => {
	test('the driver is rejected when the manager is built, not on its first streaming call', () => {
		const buffered = {
			async get() {
				return null;
			},
			async put(path: string) {
				return path;
			},
			async delete() {},
		};

		expect(() => new StorageManager(buffered as never)).toThrow(
			'Storage requires put, get, delete, exists, readStream, and writeStream capabilities.',
		);
	});
});

test('a driver that is not an object or lacks any one operation is refused', () => {
	const operations = ['put', 'get', 'delete', 'exists', 'readStream', 'writeStream'];

	const complete = Object.fromEntries(operations.map((name) => [name, async () => null]));

	expect(() => new StorageManager(complete as never)).not.toThrow();

	for (const driver of [
		null,
		'local',
		...operations.map((missing) => ({ ...complete, [missing]: undefined })),
	]) {
		expect(() => new StorageManager(driver as never)).toThrow(TypeError);
	}
});
