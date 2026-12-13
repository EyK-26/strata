/** Synthetic owner-local keys for tests; never use these fixtures in an application. */
function encryptionKeyring(encryptionKey: string = '11'.repeat(32)): string {
	return JSON.stringify({
		version: 2,
		activeKeyId: 'test',
		encryptionKeys: { test: encryptionKey },
		lookupKey: 'f1'.repeat(32),
	});
}

export { encryptionKeyring };
