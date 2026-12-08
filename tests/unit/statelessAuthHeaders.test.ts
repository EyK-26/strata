import { describe, expect, test } from 'bun:test';

import {
	readBasicCredentials,
	requestUsesHeaderCredentials,
} from '@getstrata/core/http/statelessAuth';

function withAuthorization(value?: string): Request {
	return new Request('http://example.test/', {
		headers: value === undefined ? {} : { authorization: value },
	});
}

describe('requestUsesHeaderCredentials', () => {
	test('is true only for bearer and basic schemes, in any case', () => {
		expect(requestUsesHeaderCredentials(withAuthorization('Bearer abc'))).toBe(true);
		expect(requestUsesHeaderCredentials(withAuthorization('BASIC dXNlcjpwdw=='))).toBe(true);
		expect(requestUsesHeaderCredentials(withAuthorization('Digest x'))).toBe(false);
		expect(requestUsesHeaderCredentials(withAuthorization())).toBe(false);
	});
});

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
	});
});
