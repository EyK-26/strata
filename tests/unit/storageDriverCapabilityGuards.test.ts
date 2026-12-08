import { describe, expect, test } from 'bun:test';

import {
	createStorageBindings,
	createStorageProvider,
} from '@getstrata/bootstrap/providers/storage';
import type { StorageDriver } from '@getstrata/core/storage/storage';

const message = 'Storage requires put, get, and delete capabilities.';

const complete: StorageDriver = {
	async put(path) {
		return path;
	},
	async get() {
		return null;
	},
	async delete() {},
};

describe('custom storage driver capability guards', () => {
	test('custom bindings reject missing or partial drivers at assembly', () => {
		for (const storage of [undefined, { ...complete, delete: undefined }, { put: complete.put }]) {
			expect(() => createStorageBindings({ driver: 'custom', storage: storage as never })).toThrow(
				new TypeError(message),
			);
		}

		expect(createStorageBindings({ driver: 'custom', storage: complete })).toHaveLength(1);
	});

	test('storage provider rejects a driver whose capabilities are not functions', () => {
		expect(() => createStorageProvider({ ...complete, get: 'disk' } as never)).toThrow(
			new TypeError(message),
		);
		expect(createStorageProvider(complete).name).toBe('core.storage');
	});
});
