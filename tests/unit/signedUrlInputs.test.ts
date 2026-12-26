import { describe, expect, test } from 'bun:test';

import {
	createValidateSignatureMiddleware,
	hasValidSignature,
	temporarySignedUrl,
} from '#core/http/signedUrl';

const secret = 'signed-url-inputs-secret';

describe('signed URL inputs', () => {
	test('validates a signed download carried by a native Request', () => {
		const signed = temporarySignedUrl('/downloads/report', 60, { format: 'pdf' }, secret);

		const request = new Request(new URL(signed, 'https://app.test').href);

		expect(hasValidSignature(request, secret)).toBe(true);
		expect(hasValidSignature(new Request('https://app.test/downloads/report'), secret)).toBe(false);
	});

	test('signing without a secret fails loudly', () => {
		expect(() => temporarySignedUrl('/files/1', 60, {}, undefined as unknown as string)).toThrow(
			new TypeError('Explicit signed URL secret is required.'),
		);
		expect(() =>
			createValidateSignatureMiddleware(undefined as unknown as { readonly secret: string }),
		).toThrow(new TypeError('Explicit signed URL secret is required.'));
	});

	test('paths carrying an embedded scheme are rejected', () => {
		expect(() => temporarySignedUrl('/redirect/https://evil.test', 60, {}, secret)).toThrow(
			'Signed URLs must use a same-origin absolute path.',
		);
	});
});
