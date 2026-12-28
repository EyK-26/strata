import { stringifyForStorage } from '../runtime/storedValues';

/** The text a cache keeps of a value, so every driver refuses and returns the same values. */
function cacheText(value: unknown): string {
	const text = stringifyForStorage(value, 'the cache');

	if (typeof text !== 'string') {
		throw new TypeError('Cache values must be JSON serializable.');
	}

	return text;
}

export { cacheText };
