import { expect, test } from 'bun:test';

import { mailedLink } from '../../../src/bootstrap/auth/accountLinks';

const signed = 'https://api.test/api/v1/auth/reset-password?token=t&signature=s';

test('a mailed link keeps the signed query at the address the application named', () => {
	expect(mailedLink(signed, undefined, 'acme')).toBe(signed);
	expect(mailedLink(signed, 'https://{workspace}.front.test/{workspace}/reset', 'acme')).toBe(
		'https://acme.front.test/acme/reset?token=t&signature=s',
	);
	expect(mailedLink(signed, 'https://front.test/reset', 'No slug')).toBe(
		'https://front.test/reset?token=t&signature=s',
	);
});

test('a stored slug of another shape stands in no link', () => {
	for (const slug of ['elsewhere.test/', '$&', '', 'Acme']) {
		expect(() => mailedLink(signed, 'https://{workspace}.front.test/reset', slug)).toThrow(
			'cannot stand in a link',
		);
	}
});
