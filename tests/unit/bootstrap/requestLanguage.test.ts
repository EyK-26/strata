import { afterEach, describe, expect, test } from 'bun:test';

import { installLanguages, type LanguageSetting } from '#bootstrap/language';
import { language, languageVary, requestLanguage, setLanguages, t } from '#core/language/language';
import type { Language } from '#core/language/translate';
import { Logger } from '#core/logging/logger';

const german: Language = { tag: 'de', messages: { Home: 'Start' } };

const czech: Language = { tag: 'cs', messages: { Home: 'Domů' } };

const austrian: Language = { tag: 'de-AT', messages: {} };

const reworded: Language = { tag: 'en', messages: { Home: 'Start page' } };

const lines: string[] = [];

const logger = new Logger('language', {
	sink: {
		write(line) {
			lines.push(line);
		},
	},
});

const cookies = { prefix: 'app', production: false, secret: 'a-secret-of-sufficient-length' };

function install(setting?: LanguageSetting, files: readonly Language[] = [german, czech]) {
	installLanguages({ files, setting, cookies, logger });
}

const chosen = (headers: Record<string, string> = {}) =>
	requestLanguage(new Request('https://example.test/', { headers }))?.tag;

const accepting = (header: string) => chosen({ 'accept-language': header });

afterEach(() => {
	setLanguages();
	lines.length = 0;
});

describe('without files', () => {
	test('there is nothing to choose, and the setting function is never called', () => {
		let called = false;

		install(() => {
			called = true;

			return 'de';
		}, []);
		expect(chosen({ 'accept-language': 'de' })).toBeUndefined();
		expect(languageVary()).toEqual([]);
		expect(called).toBe(false);
	});

	test('en is a language, and another tag is refused at start', () => {
		expect(() => install('en', [])).not.toThrow();
		expect(() => install('fr', [])).toThrow('language is "fr", but there is no src/lang/fr.ts.');
	});

	test('the next boot replaces what an earlier one set', () => {
		install('de');
		install(undefined, []);
		expect(language()).toBe('en');
	});
});

describe('a tag as the setting', () => {
	test('is the language everywhere, and no request decides', () => {
		install('de');
		expect([language(), t('Home'), chosen({ 'accept-language': 'cs' })]).toEqual([
			'de',
			'Start',
			undefined,
		]);
		expect(languageVary()).toEqual([]);
	});

	test('may be en, and must be the tag of a file', () => {
		install('en');
		expect(language()).toBe('en');
		for (const tag of ['fr', 'DE', 'de-AT', '']) {
			expect(() => install(tag)).toThrow(`there is no src/lang/${tag}.ts`);
		}
	});

	test('an application with only en.ts answers everybody with it', () => {
		install(undefined, [reworded]);
		expect([t('Home'), chosen({ 'accept-language': 'de' }), languageVary()]).toEqual([
			'Start page',
			undefined,
			[],
		]);
	});
});

describe('Accept-Language', () => {
	test.each([
		['de', 'de'],
		['de-AT', 'de'],
		['DE-ch', 'de'],
		['fr, cs;q=0.5', 'cs'],
		['cs;q=0.4, de;q=0.9', 'de'],
		['cs, de', 'cs'],
		['de;q=0, cs;q=0.1', 'cs'],
		['de;q=0', 'en'],
		['*', 'en'],
		['', 'en'],
		['en-GB, de;q=0.9', 'en'],
		['de;q=2, cs', 'cs'],
		['de;level=1, cs', 'cs'],
		[';;;,,,=, -, de_DE', 'en'],
		['a'.repeat(9000), 'en'],
		[`${'a-'.repeat(4500)}a`, 'en'],
		[`${'fr,'.repeat(19)}de`, 'de'],
		[`${'fr,'.repeat(200)}de`, 'en'],
	])('%s is %s', (header, tag) => {
		install();
		expect(accepting(header)).toBe(tag);
		expect(languageVary()).toEqual(['Accept-Language']);
	});

	test('is absent without the header', () => {
		install();
		expect(chosen()).toBe('en');
	});

	test('finds the closer file, and en rewords what it falls back to', () => {
		install(undefined, [german, austrian, reworded]);
		expect(accepting('de-AT')).toBe('de-AT');
		expect(requestLanguage(new Request('https://example.test/'))).toBe(reworded);
		expect(accepting('en-US, de')).toBe('en');
	});
});

describe('a function as the setting', () => {
	test('decides before the header, from the request and unsigned cookies', () => {
		install(({ request, cookies }) => {
			const path = new URL(request.url).pathname;

			return path === '/cs' ? 'cs' : cookies.get('language', { signed: false });
		});
		expect(languageVary()).toEqual(['Accept-Language', 'Cookie']);
		expect(chosen({ cookie: 'app_c_language=cs', 'accept-language': 'de' })).toBe('cs');
		expect(chosen({ cookie: 'app_c_language=de-AT' })).toBe('de');
		expect(chosen({ cookie: 'app_c_language=en', 'accept-language': 'de' })).toBe('en');
		expect(requestLanguage(new Request('https://example.test/cs'))?.tag).toBe('cs');
	});

	test.each([
		['nothing', undefined],
		['a tag without a file', 'fr'],
		['a promise', Promise.resolve('cs')],
		['a number', 7],
	])('that returns %s leaves the choice to the header', (_label, result) => {
		install((() => result) as LanguageSetting);
		expect(accepting('de')).toBe('de');
		expect(lines).toEqual([]);
	});

	test('that throws is logged and leaves the choice to the header', () => {
		install(({ cookies }) => cookies.get('not a name', { signed: false }));
		expect(accepting('de')).toBe('de');
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('The language setting failed');
	});

	test('that rejects is logged', async () => {
		install((async () => {
			throw new Error('no database');
		}) as unknown as LanguageSetting);
		expect(accepting('cs')).toBe('cs');
		await Bun.sleep(0);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('The language setting failed');
	});
});
