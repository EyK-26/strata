import { describe, expect, test } from 'bun:test';

import {
	createStorageBindings,
	createStorageProvider,
} from '@getstrata/bootstrap/providers/storage';
import {
	assertStorageDriver,
	type StorageDriver,
	StorageManager,
} from '@getstrata/core/storage/storage';

import { memoryStorageDriver } from '../fixtures/memoryStorageDriver';

const message =
	'Storage requires put, get, delete, exists, readStream, and writeStream capabilities.';

const complete: StorageDriver = memoryStorageDriver();

/** One input class per rejected shape, including each operation the manager once checked per call. */
const incomplete: readonly [string, unknown][] = [
	['no driver', undefined],
	['null', null],
	['a primitive', 'disk'],
	['only put', { put: complete.put }],
	['a buffered-only driver', { put: complete.put, get: complete.get, delete: complete.delete }],
	...(['put', 'get', 'delete', 'exists', 'readStream', 'writeStream'] as const).flatMap(
		(operation): [string, unknown][] => [
			[`no ${operation}`, { ...complete, [operation]: undefined }],
			[`a non-function ${operation}`, { ...complete, [operation]: 'disk' }],
		],
	),
];

describe('custom storage driver capability guards', () => {
	test('every entry point rejects each incomplete driver shape', () => {
		for (const [label, storage] of incomplete) {
			for (const accept of [
				() => assertStorageDriver(storage),
				() => new StorageManager(storage as never),
				() => createStorageBindings({ driver: 'custom', storage: storage as never }),
				() => createStorageProvider(storage as never),
			]) {
				expect(accept, label).toThrow(new TypeError(message));
			}
		}
	});

	test('a complete driver is accepted without a temporary URL capability', () => {
		expect(() => assertStorageDriver(complete)).not.toThrow();
		expect(new StorageManager(complete).temporaryUrls()).toBeNull();
		expect(createStorageBindings({ driver: 'custom', storage: complete })).toHaveLength(1);
		expect(createStorageProvider(complete).name).toBe('core.storage');
	});
});
