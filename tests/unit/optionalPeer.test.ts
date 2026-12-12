import { describe, expect, test } from 'bun:test';

import { missingOptionalPeer } from '../../src/core/runtime/optionalPeer.ts';

describe('missingOptionalPeer', () => {
	test('names the package, reason, and install command', () => {
		const cause = new Error('Cannot find package');

		const error = missingOptionalPeer('@node-saml/node-saml', 'to verify SAML responses', cause);

		expect(error.message).toBe(
			'Install @node-saml/node-saml to verify SAML responses (`bun add @node-saml/node-saml`).',
		);
		expect(error.cause).toBe(cause);
	});

	test('uses the same shape for eta', () => {
		const error = missingOptionalPeer('eta', 'to render HTML views', new Error('missing'));

		expect(error.message).toBe('Install eta to render HTML views (`bun add eta`).');
	});
});
