import { describe, expect, test } from 'bun:test';

import { readBasicCredentials } from '#core/http/statelessAuth';

function withAuthorization(value?: string): Request {
	return new Request('http://example.test/', {
		headers: value === undefined ? {} : { authorization: value },
	});
}

describe('readBasicCredentials', () => {
	const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');

	test('splits on the first colon so passwords may contain colons', () => {
		expect(readBasicCredentials(withAuthorization(`Basic ${encode('ada:pa:ss')}`))).toEqual({
			username: 'ada',
			password: 'pa:ss',
		});
	});

	test('returns null without the basic scheme, a token, or a colon', () => {
		expect(readBasicCredentials(withAuthorization())).toBeNull();
		expect(readBasicCredentials(withAuthorization('Basic'))).toBeNull();
		expect(readBasicCredentials(withAuthorization('Basic    '))).toBeNull();
		expect(readBasicCredentials(withAuthorization(`Bearer ${encode('a:b')}`))).toBeNull();
		expect(readBasicCredentials(withAuthorization(`Basic ${encode('no-separator')}`))).toBeNull();
		expect(readBasicCredentials(withAuthorization('Basic !!!'))).toBeNull();
		for (const proof of [':password', '  :password', 'ada\0:password']) {
			expect(readBasicCredentials(withAuthorization(`Basic ${encode(proof)}`))).toBeNull();
		}
	});
});
