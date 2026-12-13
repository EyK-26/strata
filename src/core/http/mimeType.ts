/** Parameters are metadata; callers choose their own policy for a missing media type. */
function normalizeMimeType(mimeType: string): string {
	return mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

export { normalizeMimeType };
