export const ENVELOPE_LIMIT = 64 * 1024;

export function assertUploadLimit(maxBytes: number) {
	if (
		!Number.isSafeInteger(maxBytes) ||
		maxBytes <= 0 ||
		maxBytes > Number.MAX_SAFE_INTEGER - ENVELOPE_LIMIT
	) {
		throw new RangeError('Upload limit must be a positive safe integer.');
	}
}
