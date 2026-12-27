import { describe, expect, test } from 'bun:test';

import {
	createFlashCookie,
	flashCookieName,
	flashResponse,
	flashSessionOptionsFromEnvironment,
	pullFlash,
	withFlashClear,
} from '#core/http/flashSession';

import { useMarkedLanguage } from '../helpers/markedLanguage';
import { restoreEnvVar } from '../helpers/restoreEnv';

describe('flashSession', () => {
	test('stores and reads a flash message from cookies', () => {
		const cookie = createFlashCookie(
			{ level: 'success', message: 'Saved.' },
			flashSessionOptionsFromEnvironment(process.env),
		);

		const request = new Request('http://example.test/organizations', {
			headers: { cookie: cookie.split(';')[0] ?? '' },
		});

		expect(pullFlash(request, flashSessionOptionsFromEnvironment(process.env))).toEqual({
			level: 'success',
			message: 'Saved.',
		});
	});

	test('flashResponse attaches a flash cookie to the response', () => {
		const response = flashResponse(
			Response.redirect('/organizations', 302),
			{
				level: 'success',
				message: 'Organization created.',
			},
			flashSessionOptionsFromEnvironment(process.env),
		);

		expect(response.status).toBe(302);
		expect(response.headers.get('set-cookie')).toContain('strata_flash=');
	});

	test('withFlashClear removes the flash cookie', () => {
		const response = withFlashClear(
			new Response('ok'),
			flashSessionOptionsFromEnvironment(process.env),
		);

		expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
	});

	test('FLASH_COOKIE_NAME overrides the default cookie', () => {
		const previous = process.env.FLASH_COOKIE_NAME;

		process.env.FLASH_COOKIE_NAME = 'app_flash';

		try {
			expect(flashCookieName(process.env)).toBe('app_flash');
			expect(
				createFlashCookie(
					{ level: 'info', message: 'Hi' },
					flashSessionOptionsFromEnvironment(process.env),
				),
			).toContain('app_flash=');
		} finally {
			restoreEnvVar('FLASH_COOKIE_NAME', previous);
		}
	});
});

test('a message whose cookie a browser would drop is refused', () => {
	const options = {
		cookieName: 'f',
		secret: 'flash-secret-of-sufficient-length',
		production: true,
	};

	const cookie = (cookieName: string, message: string) =>
		createFlashCookie({ level: 'success', message }, { ...options, cookieName });

	const message = 'x'.repeat(2800);

	// Lengthen the name to meet the limit exactly, then pass it by one byte.
	const spare = 4096 - Buffer.byteLength(cookie('f', message));

	const name = 'f'.repeat(spare + 1);

	expect(Buffer.byteLength(cookie(name, message))).toBe(4096);
	expect(() => cookie(`${name}f`, message)).toThrow('The flash message is too long for a cookie');
});

describe('a flash in another language', () => {
	useMarkedLanguage();

	test('is written translated', () => {
		const options = flashSessionOptionsFromEnvironment(process.env);

		const cookie = createFlashCookie({ level: 'success', message: 'Role changed.' }, options);

		const request = new Request('http://example.test/', {
			headers: { cookie: cookie.split(';')[0] ?? '' },
		});

		expect(pullFlash(request, options)?.message).toBe('[[Role changed.]]');
	});
});
