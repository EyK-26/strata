/**
 * A model reads encrypted columns as plaintext, so a store that serialised one would keep that
 * plaintext. The model layer says which values are such models; the stores refuse them.
 */
type Detector = (value: unknown) => boolean;

/** Unset until an application declares an encrypted column, so serialising costs nothing extra. */
let detect: Detector | undefined;

function detectPlaintextModels(detector: Detector): void {
	detect = detector;
}

/** `JSON.stringify` for a value that is about to be stored outside the model's table. */
function stringifyForStorage(value: unknown, store: string): string | undefined {
	if (!detect) {
		return JSON.stringify(value);
	}

	return JSON.stringify(value, function (this: Record<string, unknown>, key, serialized) {
		// The holder still has the model; `serialized` is what its toJSON returned.
		if (detect?.(this[key])) {
			throw new TypeError(
				`A model with encrypted columns cannot go into ${store}: it would be stored as plaintext. Store its id, or the columns you choose from it.`,
			);
		}

		return serialized;
	});
}

export { detectPlaintextModels, stringifyForStorage };
