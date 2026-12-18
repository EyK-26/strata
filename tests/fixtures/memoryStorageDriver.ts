import type { StorageDriver } from '@getstrata/core/storage/storage';

/** A complete in-memory driver for tests that need a custom adapter, not a real backend. */
export function memoryStorageDriver(
	objects: Map<string, Uint8Array> = new Map(),
): StorageDriver & { readonly objects: Map<string, Uint8Array> } {
	return {
		objects,
		async put(path, contents) {
			objects.set(
				path,
				typeof contents === 'string' ? new TextEncoder().encode(contents) : contents,
			);

			return path;
		},
		async get(path) {
			return objects.get(path) ?? null;
		},
		async delete(path) {
			objects.delete(path);
		},
		async exists(path) {
			return objects.has(path);
		},
		async readStream(path) {
			const bytes = objects.get(path);

			return bytes === undefined ? null : new Blob([bytes]).stream();
		},
		async writeStream(path, contents) {
			const blob = contents instanceof Blob ? contents : await Bun.readableStreamToBlob(contents);

			objects.set(path, new Uint8Array(await blob.arrayBuffer()));

			return path;
		},
	};
}
