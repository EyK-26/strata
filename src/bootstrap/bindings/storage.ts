import { type FactoryServiceDeclaration, service } from '@getstrata/core/contracts/services';
import {
	assertStorageDriver,
	CORE_STORAGE_TOKEN,
	createStorageDriver,
	snapshotStorageConfig,
	type StorageConfig,
	type StorageDriver,
	StorageManager,
} from '@getstrata/core/storage/storage';

type StorageBindingOptions =
	StorageConfig | { readonly driver: 'custom'; readonly storage: StorageDriver };

/** Capture validated settings before application resources can open. */
function createStorageBindings(
	config: StorageBindingOptions,
): readonly FactoryServiceDeclaration[] {
	let create: () => StorageDriver;

	if (config.driver === 'custom') {
		const driver = config.storage;

		// Custom drivers are checked at assembly, never initializing unused local/S3 configuration.
		assertStorageDriver(driver);
		create = () => driver;
	} else {
		const snapshot = snapshotStorageConfig(config);

		create = () => createStorageDriver(snapshot);
	}

	return Object.freeze([
		service(CORE_STORAGE_TOKEN, {
			lifetime: 'application',
			dependencies: [] as const,
			create: () => new StorageManager(create()),
		}),
	]);
}

export type { StorageBindingOptions };
export { CORE_STORAGE_TOKEN, createStorageBindings };
