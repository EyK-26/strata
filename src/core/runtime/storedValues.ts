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

function refusal(store: string): TypeError {
	return new TypeError(
		`A model with encrypted columns cannot go into ${store}: it would be stored as plaintext. Store its id, or the columns you choose from it.`,
	);
}

/** For a store that keeps the value itself. */
function assertStorable(value: unknown, store: string): void {
	if (detect?.(value)) {
		throw refusal(store);
	}
}

/** `JSON.stringify` for a value that is about to be stored outside the model's table. */
function stringifyForStorage(value: unknown, store: string): string | undefined {
	if (!detect) {
		return JSON.stringify(value);
	}

	return JSON.stringify(value, function (this: Record<string, unknown>, key, serialized) {
		// The holder still has the model; `serialized` is what its toJSON returned.
		assertStorable(this[key], store);

		return serialized;
	});
}

export { assertStorable, detectPlaintextModels, stringifyForStorage };
