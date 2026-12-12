/** A storage key is relative to its adapter and must never cross a caller-owned prefix. */
function normalizeStorageKey(path: string): string {
	if (typeof path !== 'string' || /[\\\u0000-\u001f\u007f-\u009f]/u.test(path)) {
		throw new TypeError('Storage keys must not contain backslashes or control characters.');
	}

	const parts = path.trim().replace(/^\/+|\/+$/gu, '').split('/').filter(Boolean);

	if (
		!parts.length ||
		parts.some((part) => part === '.' || part === '..') ||
		/^[a-z]:/iu.test(parts[0] ?? '')
	) {
		throw new TypeError('Storage keys must be nonempty relative paths without dot segments.');
	}

	return parts.join('/');
}

export { normalizeStorageKey };
