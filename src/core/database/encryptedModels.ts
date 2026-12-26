import { detectPlaintextModels } from '../runtime/storedValues';

import { Model } from './model.ts';
import { getModelBinding, loadedRelations } from './modelAccess.ts';

/** Whether a value holds a model with encrypted columns, itself or in a loaded relation. */
function holdsEncrypted(value: unknown, seen: Set<unknown>): boolean {
	if (value === null || typeof value !== 'object' || seen.has(value)) {
		return false;
	}

	seen.add(value);

	if (value instanceof Model) {
		return (
			getModelBinding(value).table.cipher != null || holdsEncrypted(loadedRelations(value), seen)
		);
	}

	const prototype = Object.getPrototypeOf(value);

	const items =
		value instanceof Map || value instanceof Set
			? [...value.values()]
			: Array.isArray(value) || prototype === Object.prototype || prototype === null
				? Object.values(value)
				: [];

	return items.some((item) => holdsEncrypted(item, seen));
}

/** Called once the application has an encrypted column. */
function registerEncryptedTables(): void {
	detectPlaintextModels((value) => holdsEncrypted(value, new Set()));
}

export { registerEncryptedTables };
